import express from 'express';
import { db } from '../db.js';
import { depenses, categoriesDepenses, approvalsDepenses, remboursementsEmployes, auditLogs, employes, liteIdempotency, entreprises, users, ecritures } from '../schema.js';
import { eq, and, gte, lte, desc, asc } from 'drizzle-orm';
import { createEcritureDepense, createEcritureDepenseLite, createEcritureChargeNoteFraisLite } from '../services/comptabiliteService.js';
import { enregistrerDecaissementTresorerie, getOrCreateCaisseAccount, assertTreasuryBehavior } from '../services/tresorerieService.js';
import { claimIdempotentOperation } from '../middleware/idempotency.js';
import { resolveOperationDate, resolveUpdatedDate } from '../utils/operationDate.js';

const router = express.Router();

// ==========================================
// CRUD CATÉGORIES DÉPENSES
// ==========================================

router.get('/categories', async (req, res) => {
  try {
    const categories = await db.query.categoriesDepenses.findMany({
      where: eq(categoriesDepenses.entrepriseId, req.entrepriseId)
    });
    res.json(categories);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/categories', async (req, res) => {
  try {
    const { nom, description, limiteApproval } = req.body;
    const result = await db.insert(categoriesDepenses).values({
      entrepriseId: req.entrepriseId,
      nom,
      description,
      limiteApproval: parseFloat(limiteApproval) || 0
    }).returning();
    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// CRUD EMPLOYÉS (annuaire pour les notes de frais)
// Seuls les champs simples sont exposés ici : les champs de paie
// (salaire, CNPS, indemnités, avantages en nature, documents) ne sont
// pas gérés par ce module et restent nullables dans la table.
// ==========================================

const EMPLOYE_SIMPLE_FIELDS = ['nom', 'prenom', 'telephone', 'email', 'poste', 'departement', 'matricule', 'dateEmbauche', 'typeContrat'];

function employePayload(body = {}) {
  const payload = {};
  for (const field of EMPLOYE_SIMPLE_FIELDS) {
    const value = body[field];
    if (value === undefined) continue;
    payload[field] = value === '' ? null : value;
  }
  if (payload.dateEmbauche !== undefined) {
    payload.dateEmbauche = resolveUpdatedDate(payload.dateEmbauche, "La date d'embauche", { nullable: true });
  }
  if (payload.nom !== undefined && payload.nom !== null) payload.nom = String(payload.nom).trim();
  if (payload.prenom !== undefined && payload.prenom !== null) payload.prenom = String(payload.prenom).trim();
  return payload;
}

function isUniqueViolation(error) {
  return error?.cause?.code === '23505' || error?.code === '23505';
}

// Liaison annuaire ↔ compte utilisateur (question ouverte depuis le
// 22 nov. 2026) : depense.employeId est l'id du COMPTE utilisateur, pas
// l'id de l'annuaire. La recherche du nom dans le remboursement essaie
// donc d'abord employes.userId = depense.employeId, puis — repli pour
// les dépenses déjà enregistrées — employes.id = depense.employeId.
// Côté annuaire, le lien se pose explicitement : POST /employes et
// PUT /employes/:id acceptent un userId optionnel (id d'un compte de la
// même entreprise, vérifié ; null = retirer le lien). Aucune liaison
// automatique n'est imposée : c'est la règle à trancher par Cap (lier à
// la création ? lier plus tard ? proposer le lien dans le formulaire ?).
// Il n'y a pas de contrainte d'unicité sur employes.user_id : deux lignes
// d'annuaire pourraient pointer vers le même compte — à trancher aussi.
async function resolveLinkedUserId({ entrepriseId, userId, executor = db }) {
  if (userId === undefined) return undefined;
  if (userId === null) return null;
  const linkedId = Number(userId);
  if (!Number.isSafeInteger(linkedId) || linkedId <= 0) {
    throw Object.assign(new Error('Identifiant de compte utilisateur invalide.'), { status: 400 });
  }
  const [user] = await executor.select({ id: users.id }).from(users).where(and(
    eq(users.id, linkedId),
    eq(users.entrepriseId, entrepriseId),
  )).limit(1);
  if (!user) {
    throw Object.assign(new Error('Compte utilisateur introuvable dans cette entreprise.'), { status: 400 });
  }
  return linkedId;
}

router.get('/employes/list', async (req, res) => {
  try {
    const employesList = await db.query.employes.findMany({
      where: and(eq(employes.entrepriseId, req.entrepriseId), eq(employes.actif, true)),
      orderBy: [asc(employes.nom), asc(employes.prenom)],
    });
    res.json(employesList);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/employes', async (req, res) => {
  try {
    const nom = String(req.body.nom || '').trim();
    const prenom = String(req.body.prenom || '').trim();
    if (!nom || !prenom) {
      return res.status(400).json({ error: 'Nom et prénom sont obligatoires.' });
    }
    const created = await db.transaction(async (tx) => {
      const linkedUserId = await resolveLinkedUserId({
        entrepriseId: req.entrepriseId,
        userId: req.body.userId,
        executor: tx,
      });
      const [row] = await tx.insert(employes).values({
        entrepriseId: req.entrepriseId,
        ...(linkedUserId !== undefined ? { userId: linkedUserId } : {}),
        ...employePayload(req.body),
        nom,
        prenom,
      }).returning();
      await tx.insert(auditLogs).values({
        entrepriseId: req.entrepriseId,
        userId: req.user?.id || null,
        action: 'CREATE',
        tableName: 'employes',
        recordId: row.id,
        description: `Employé créé: ${prenom} ${nom}`,
      });
      return row;
    });
    res.status(201).json(created);
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'Ce matricule est déjà utilisé par un autre employé.' });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.put('/employes/:id', async (req, res) => {
  try {
    const employeId = Number(req.params.id);
    if (!Number.isSafeInteger(employeId) || employeId <= 0) {
      return res.status(400).json({ error: 'Identifiant d’employé invalide.' });
    }
    const updates = employePayload(req.body);
    if (updates.nom === null || updates.prenom === null) {
      return res.status(400).json({ error: 'Nom et prénom ne peuvent pas être vides.' });
    }
    if (req.body.userId !== undefined) {
      updates.userId = await resolveLinkedUserId({
        entrepriseId: req.entrepriseId,
        userId: req.body.userId,
      });
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'Aucun champ à modifier.' });
    }
    const updated = await db.transaction(async (tx) => {
      const [previous] = await tx.select().from(employes).where(and(
        eq(employes.id, employeId),
        eq(employes.entrepriseId, req.entrepriseId),
      )).limit(1);
      if (!previous) throw Object.assign(new Error('Employé introuvable.'), { status: 404 });
      const [row] = await tx.update(employes).set(updates).where(and(
        eq(employes.id, employeId),
        eq(employes.entrepriseId, req.entrepriseId),
      )).returning();
      await tx.insert(auditLogs).values({
        entrepriseId: req.entrepriseId,
        userId: req.user?.id || null,
        action: 'UPDATE',
        tableName: 'employes',
        recordId: row.id,
        description: `Employé modifié: ${(row.prenom || '').trim()} ${(row.nom || '').trim()}`.trim(),
      });
      return row;
    });
    res.json(updated);
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'Ce matricule est déjà utilisé par un autre employé.' });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.delete('/employes/:id', async (req, res) => {
  try {
    const employeId = Number(req.params.id);
    if (!Number.isSafeInteger(employeId) || employeId <= 0) {
      return res.status(400).json({ error: 'Identifiant d’employé invalide.' });
    }
    const deactivated = await db.transaction(async (tx) => {
      const [previous] = await tx.select().from(employes).where(and(
        eq(employes.id, employeId),
        eq(employes.entrepriseId, req.entrepriseId),
        eq(employes.actif, true),
      )).limit(1);
      if (!previous) throw Object.assign(new Error('Employé introuvable.'), { status: 404 });
      const [row] = await tx.update(employes).set({ actif: false }).where(and(
        eq(employes.id, employeId),
        eq(employes.entrepriseId, req.entrepriseId),
      )).returning();
      await tx.insert(auditLogs).values({
        entrepriseId: req.entrepriseId,
        userId: req.user?.id || null,
        action: 'DELETE',
        tableName: 'employes',
        recordId: row.id,
        description: `Employé désactivé: ${(row.prenom || '').trim()} ${(row.nom || '').trim()}`.trim(),
      });
      return row;
    });
    res.json(deactivated);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// ==========================================
// ENREGISTREMENT DÉPENSES
// ==========================================

export async function createExpense(req, res) {
  try {
    const { categorieId, montant, dateDepense, description, justificatifUrl, récurrente, fréquenceRécurrence, ipAddress } = req.body;
    const numericAmount = Number(montant);
    // Date choisie (défaut : jour de saisie), conservée telle quelle :
    // dépense, écriture et mouvement de trésorerie portent la même date.
    const dateDepenseChoisie = resolveOperationDate(dateDepense, 'La date de la dépense');
    if (!Number.isFinite(numericAmount) || numericAmount <= 0 || !String(description || '').trim()) {
      return res.status(400).json({ error: 'Montant, date et description sont obligatoires et doivent être valides' });
    }
    const isLiteExpense = req.isLiteExpense === true;
    const modePaiement = req.body.modePaiement || 'especes';
    if (isLiteExpense && !['especes', 'banque'].includes(modePaiement)) {
      return res.status(400).json({ error: 'Mode de paiement invalide' });
    }
    const result = await db.transaction(async (tx) => {
    // Shared by photo and ordinary writes so a photo review cannot race a
    // concurrent expense creation in this company. Other companies stay independent.
    await tx.select({ id: entreprises.id }).from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId)).for('update');
    const idempotency = await claimIdempotentOperation({
      entrepriseId: req.entrepriseId,
      idempotencyKey: req.idempotencyKey,
      insertClaim: async () => {
        const [claim] = await tx.insert(liteIdempotency).values({
          entrepriseId: req.entrepriseId,
          idempotencyKey: req.idempotencyKey,
        }).onConflictDoNothing().returning();
        return claim;
      },
      findByKey: async () => {
        const [existing] = await tx.select().from(liteIdempotency)
          .where(eq(liteIdempotency.idempotencyKey, req.idempotencyKey))
          .limit(1);
        return existing;
      },
    });
    if (idempotency.replay) return idempotency;
    if (req.beforeCreateExpense) await req.beforeCreateExpense(tx);
    // Réglages de trésorerie (compte bancaire exigé / découvert
    // bloqué) : contrôlés avant l'insertion, dans la transaction.
    if (isLiteExpense) {
      await assertTreasuryBehavior({
        entrepriseId: req.entrepriseId,
        montant: numericAmount,
        modePaiement: modePaiement === 'banque' ? 'virement' : modePaiement,
        compteBancaireId: req.body.compteBancaireId ? Number(req.body.compteBancaireId) : null,
        direction: 'decaissement',
        executor: tx,
      });
    }
    let categorie = null;

    if (categorieId) {
      [categorie] = await tx.select().from(categoriesDepenses).where(and(eq(categoriesDepenses.id, parseInt(categorieId)), eq(categoriesDepenses.entrepriseId, req.entrepriseId))).limit(1);
    }

    if (!categorie) {
      [categorie] = await tx.select().from(categoriesDepenses).where(eq(categoriesDepenses.entrepriseId, req.entrepriseId)).limit(1);
    }

    if (!categorie) {
      [categorie] = await tx.insert(categoriesDepenses).values({
        entrepriseId: req.entrepriseId,
        nom: 'Divers',
        description: 'Dépenses courantes enregistrées depuis ComptaOrion Lite'
      }).returning();
    }
    
    const depense = await tx.insert(depenses).values({
      entrepriseId: req.entrepriseId,
      employeId: req.user.id,
      categorieId: categorie.id,
      montant: numericAmount,
      dateDepense: dateDepenseChoisie,
      description: String(description).trim(),
      justificatifUrl,
      récurrente: récurrente || false,
      fréquenceRécurrence,
      statut: isLiteExpense ? 'approuvée' : 'en_attente',
      montantApprouve: isLiteExpense ? numericAmount : 0
    }).returning();

    let ecritureComptable = null;
    if (isLiteExpense) {
      ecritureComptable = await createEcritureDepenseLite({
        entrepriseId: req.entrepriseId,
        reference: `LITE-EXP-${depense[0].id}`,
        dateDepense: depense[0].dateDepense,
        description: depense[0].description,
        montant: numericAmount,
        modePaiement,
        categorieNom: categorie?.nom || null,
        compteBancaireId: req.body.compteBancaireId ? Number(req.body.compteBancaireId) : null,
        executor: tx
      });
      // Décaissement en trésorerie (miroir des encaissements) : la
      // dépense directe sort de la caisse/banque, le module Trésorerie
      // doit le refléter. Espèces → compte « Caisse » ; banque → compte
      // désigné uniquement (sans compte, rien n'est écrit). Dans la même
      // transaction que l'écriture : échec = annulation complète.
      // Dédupliqué par pièce (LITE-EXP-<id>).
      const compteBancaireId = req.body.compteBancaireId ? Number(req.body.compteBancaireId) : null;
      await enregistrerDecaissementTresorerie({
        entrepriseId: req.entrepriseId,
        montant: numericAmount,
        dateTransaction: depense[0].dateDepense,
        reference: `LITE-EXP-${depense[0].id}`,
        numeroPiece: `LITE-EXP-${depense[0].id}`,
        modePaiement: modePaiement === 'banque' ? 'virement' : modePaiement,
        compteBancaireId,
        description: `Dépense Lite - ${depense[0].description}`,
        categorie: 'Dépense',
        tiersNom: null,
        userId: req.user.id,
        executor: tx,
      });
    } else {
      // Les dépenses du workflow standard restent soumises aux approbations.
      await tx.insert(approvalsDepenses).values({
        entrepriseId: req.entrepriseId,
        depenseId: depense[0].id,
        etape: 'manager',
        statut: 'en_attente'
      });
    }

    // Audit
    await tx.insert(auditLogs).values({
      entrepriseId: req.entrepriseId,
      userId: req.user.id,
      action: 'CREATE',
      tableName: 'depenses',
      recordId: depense[0].id,
      description: `Dépense créée: ${description} (${montant} XOF)`,
      ipAddress
    });

    const body = { ...depense[0], ecritureComptableId: ecritureComptable?.id || null };
    if (req.idempotencyKey) await tx.update(liteIdempotency).set({ status: 'completed', responseStatus: 200, responseBody: body, updatedAt: new Date() }).where(and(eq(liteIdempotency.entrepriseId, req.entrepriseId), eq(liteIdempotency.idempotencyKey, req.idempotencyKey)));
    return { replay: false, status: 200, body };
    });
    return res.status(result.status).json(result.body);
  } catch (error) {
    const status = error.status || 500;
    res.status(status).json({ ...(status === 409 && error.details ? error.details : {}), error: status >= 500
      ? 'Impossible d’enregistrer la dépense. La saisie est conservée à l’écran; réessayez.'
      : error.message });
  }
}
router.post('/create', createExpense);
router.post('/lite-create', (req, res) => {
  req.isLiteExpense = true;
  return createExpense(req, res);
});

router.get('/list', async (req, res) => {
  try {
    const { employeId } = req.query;
    const where = [eq(depenses.entrepriseId, req.entrepriseId)];
    if (employeId) where.push(eq(depenses.employeId, parseInt(employeId)));

    const depensesList = await db.query.depenses.findMany({
      where: and(...where)
    });
    res.json(depensesList);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// WORKFLOW D'APPROBATION
// ==========================================

router.post('/approve/:depenseId/:etape', async (req, res) => {
  try {
    const { depenseId, etape } = req.params;
    const { statut, raison, userId } = req.body;
    const depenseId_int = parseInt(depenseId);

    const depense = await db.query.depenses.findFirst({
      where: eq(depenses.id, depenseId_int)
    });

    if (!depense) {
      return res.status(404).json({ error: 'Dépense non trouvée' });
    }

    // Bug C : une dépense déjà approuvée (cas des dépenses Lite, qui
    // naissent « approuvée ») pouvait repasser par l'approbation : la
    // 1re étape créait une 2e charge DEP-<id> en double, la 2e levait
    // un 500. L'approbation n'est possible que sur une dépense en
    // attente.
    if (depense.statut !== 'en_attente') {
      return res.status(400).json({ error: `Cette dépense est déjà ${depense.statut} : elle ne peut pas être approuvée.` });
    }

    // Approbation et création de l'écriture de charge en une seule
    // transaction : si la charge ne peut pas être comptabilisée (compte
    // 421 ou compte de charge manquant), l'approbation est annulée et
    // peut être rejouée — la dépense ne reste jamais « approuvée » sans
    // écriture (exercice 2026 : approbation sans écriture, charge de
    // 15 000 absente du résultat).
    const approval = await db.transaction(async (tx) => {
      // Mettre à jour approbation
      const [row] = await tx.update(approvalsDepenses).set({
        statut: statut, // approuvée, rejetée
        dateApprobation: new Date(),
        approbateurId: userId,
        raison
      }).where(
        and(
          eq(approvalsDepenses.depenseId, depenseId_int),
          eq(approvalsDepenses.etape, etape)
        )
      ).returning();

      // Bug C : l'étape demandée doit exister. Sans ligne, la mise à
      // jour ne trouvait rien et poursuivait quand même — l'étape
      // manager était sautée silencieusement.
      if (!row) {
        throw Object.assign(new Error(`Étape d'approbation « ${etape} » introuvable pour cette dépense`), { status: 404 });
      }

      // Si rejetée, changer statut dépense
      if (statut === 'rejetée') {
        await tx.update(depenses).set({
          statut: 'rejetée'
        }).where(eq(depenses.id, depenseId_int));

        return { row, rejetee: true };
      }

      // Déterminer prochaine étape
      let prochainEtape = null;
      if (etape === 'manager') prochainEtape = 'comptable';

      if (prochainEtape) {
        await tx.insert(approvalsDepenses).values({
          entrepriseId: depense.entrepriseId,
          depenseId: depenseId_int,
          etape: prochainEtape,
          statut: 'en_attente'
        });
      } else {
        // Toutes les approbations terminées : la charge entre au
        // résultat (OD : D charge configurée / C personnel configuré,
        // défauts classe 6 / 421), comme ComptaOrion
        // le fait via createEcritureChargeNoteFrais. Le remboursement
        // soldera ensuite le 421 (createEcritureDepense).
        const [categorie] = await tx.select().from(categoriesDepenses).where(and(
          eq(categoriesDepenses.id, depense.categorieId),
          eq(categoriesDepenses.entrepriseId, depense.entrepriseId)
        )).limit(1);
        await createEcritureChargeNoteFraisLite({
          entrepriseId: depense.entrepriseId,
          depenseId: depenseId_int,
          dateDepense: depense.dateDepense,
          description: depense.description || 'Dépense',
          montant: Number(depense.montant),
          categorieNom: categorie?.nom || null,
          executor: tx
        });
        await tx.update(depenses).set({
          statut: 'approuvée',
          montantApprouve: depense.montant
        }).where(eq(depenses.id, depenseId_int));
      }

      return { row, rejetee: false };
    });

    if (approval.rejetee) {
      return res.json({ message: 'Dépense rejetée' });
    }

    res.json({ message: `Dépense approuvée pour l'étape: ${etape}`, approval: approval.row });
  } catch (error) {
    // Bug C : la route renvoyait toujours 500, masquant les 404/409
    // (ex. « Une écriture existe déjà pour cette dépense » levée en
    // 409 par la déduplication). Le statut de l'erreur est respecté.
    res.status(error.status || 500).json({ error: error.message });
  }
});

// ==========================================
// REMBOURSEMENT EMPLOYÉS
// ==========================================

router.post('/remboursement', async (req, res) => {
  try {
    const { entrepriseId, depenseId, montantRembourse, dateRemboursement, methodePaiement, userId, compteBancaireId } = req.body;
    const entrepriseIdEffectif = req.entrepriseId || parseInt(entrepriseId);
    const montantRembourseNumerique = Number(montantRembourse);
    const dateRemboursementChoisie = resolveOperationDate(dateRemboursement, 'La date du remboursement');
    if (!Number.isFinite(montantRembourseNumerique) || montantRembourseNumerique <= 0) {
      return res.status(400).json({ error: 'Le montant du remboursement doit être positif.' });
    }

    const depense = await db.query.depenses.findFirst({
      where: eq(depenses.id, parseInt(depenseId))
    });

    if (!depense) {
      return res.status(404).json({ error: 'Dépense non trouvée' });
    }

    // Bug B : une dépense Lite est payée à sa création (écriture
    // LITE-EXP-<id> : D charge / C trésorerie) — il n'y a AUCUNE dette
    // 421 à solder. Le remboursement créait pourtant une 2e sortie
    // (RMB-<id> : D 421 / C 57). On refuse donc le remboursement quand
    // aucune écriture de charge DEP-<id> (approbation) n'existe : la
    // dette 421 n'existe que pour les dépenses passées par le workflow
    // d'approbation.
    const [chargeApprouvee] = await db.select({ id: ecritures.id }).from(ecritures).where(and(
      eq(ecritures.entrepriseId, entrepriseIdEffectif),
      eq(ecritures.numeroPiece, `DEP-${parseInt(depenseId)}`),
    )).limit(1);
    if (!chargeApprouvee) {
      return res.status(400).json({ error: 'Cette dépense n’a pas de charge approuvée à rembourser (dépenses payées à la création : aucun remboursement).' });
    }
    // Sur-remboursement : le total remboursé ne peut pas dépasser le
    // montant approuvé de la dépense.
    const totalApresRemboursement = Number(depense.montantRembourse || 0) + montantRembourseNumerique;
    if (totalApresRemboursement > Number(depense.montantApprouve || depense.montant || 0)) {
      return res.status(400).json({ error: 'Le montant remboursé dépasserait le montant approuvé de la dépense.' });
    }

    // Garde-fou caisse (bug H) : un remboursement en espèces ne peut
    // pas rendre la caisse négative. Vérifié AVANT l'insertion (le
    // décaissement de trésorerie, plus bas, est en try/catch et ne
    // bloquerait pas l'enregistrement).
    if (methodePaiement === 'especes') {
      const caisse = await getOrCreateCaisseAccount({ entrepriseId: entrepriseIdEffectif, executor: db });
      if (Number(caisse?.soldeActuel || 0) < montantRembourseNumerique) {
        return res.status(400).json({ error: 'Solde de caisse insuffisant : enregistrez d’abord le solde d’ouverture ou un encaissement.' });
      }
    }

    // Récupérer le nom de l'employé. depense.employeId est l'id du COMPTE
    // utilisateur : on cherche d'abord un employé lié par userId, puis —
    // repli — un employé dont l'id d'annuaire égale cet id.
    let employeNom = 'Employé';
    if (depense.employeId) {
      const employe = await db.query.employes.findFirst({
        where: and(
          eq(employes.userId, depense.employeId),
          eq(employes.entrepriseId, entrepriseIdEffectif),
        ),
      }) || await db.query.employes.findFirst({
        where: and(
          eq(employes.id, depense.employeId),
          eq(employes.entrepriseId, entrepriseIdEffectif),
        ),
      });
      if (employe) {
        employeNom = `${employe.prenom || ''} ${employe.nom || ''}`.trim();
      }
    }

    // Réglages de trésorerie (compte bancaire exigé / découvert
    // bloqué) : contrôlés avant l'enregistrement du remboursement.
    try {
      await assertTreasuryBehavior({
        entrepriseId: entrepriseIdEffectif,
        montant: montantRembourseNumerique,
        modePaiement: methodePaiement === 'especes' ? 'especes' : 'virement',
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null,
        direction: 'decaissement',
        executor: db,
      });
    } catch (behaviorError) {
      return res.status(behaviorError.status || 400).json({ error: behaviorError.message });
    }

    // Créer remboursement
    const remboursement = await db.insert(remboursementsEmployes).values({
      entrepriseId: entrepriseIdEffectif,
      depenseId: parseInt(depenseId),
      montantRembourse: montantRembourseNumerique,
      dateRemboursement: dateRemboursementChoisie,
      methodePaiement,
      statut: 'complété'
    }).returning();

    // Mettre à jour montant remboursé dans dépense.
    // Postgres renvoie les décimales en CHAÎNES (« 0.00 ») : convertir
    // en nombre AVANT l'addition, sinon « 0.00 » + 15000 = « 0.0015000 »
    // (concaténation), montantRembourse 0,00 et statut
    // « partiellement_remboursée » au lieu de « remboursée »
    // (exercice 2026, dépense de 15 000).
    const totalRembourse = Number(depense.montantRembourse || 0) + montantRembourseNumerique;
    await db.update(depenses).set({
      montantRembourse: totalRembourse,
      statut: totalRembourse >= Number(depense.montantApprouve || 0) ? 'remboursée' : 'partiellement_remboursée'
    }).where(eq(depenses.id, parseInt(depenseId)));

    // Créer écriture comptable automatique
    try {
      await createEcritureDepense({
        entrepriseId: entrepriseIdEffectif,
        reference: `RMB-${remboursement[0].id}`,
        dateRemboursement: dateRemboursementChoisie,
        employeNom,
        description: depense.description || 'Dépense',
        montant: montantRembourseNumerique,
        modePaiement: methodePaiement === 'especes' ? 'especes' : 'virement',
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null
      });
      console.log(`Écriture comptable créée pour remboursement dépense ${depenseId}`);
    } catch (comptaError) {
      console.error('Erreur création écriture comptable dépense:', comptaError.message);
    }

    // Décaissement en trésorerie (miroir des encaissements) : le
    // remboursement sort de la caisse/banque. Dédupliqué par pièce
    // (RMB-<id>) : un rejeu ne crée pas de doublon. Comme l'écriture
    // ci-dessus, un échec est journalisé sans faire échouer la réponse
    // (le remboursement reste enregistré et rejouable sans doublon).
    // Bug D/E : un virement/banque sans compte désigné n'écrit aucun
    // mouvement — signalé dans la réponse (champ `tresorerie`), pas
    // seulement en log.
    let mouvementTresorerie = null;
    let avertissementTresorerie = null;
    try {
      mouvementTresorerie = await enregistrerDecaissementTresorerie({
        entrepriseId: entrepriseIdEffectif,
        montant: montantRembourseNumerique,
        dateTransaction: dateRemboursementChoisie,
        reference: `RMB-${remboursement[0].id}`,
        numeroPiece: `RMB-${remboursement[0].id}`,
        modePaiement: methodePaiement === 'especes' ? 'especes' : 'virement',
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null,
        description: `Remboursement dépense ${employeNom} - ${depense.description || 'Dépense'}`,
        categorie: 'Remboursement dépense',
        tiersNom: employeNom,
        userId: req.user?.id || userId || null,
      });
      console.log(`Trésorerie alimentée pour remboursement dépense ${depenseId}`);
    } catch (tresorerieError) {
      console.error('Erreur alimentation trésorerie remboursement:', tresorerieError.message);
      if (tresorerieError?.status === 400) avertissementTresorerie = tresorerieError.message;
    }
    if (!mouvementTresorerie && !avertissementTresorerie && methodePaiement !== 'especes' && methodePaiement !== 'cheque') {
      avertissementTresorerie = 'Aucun mouvement de trésorerie enregistré : aucun compte bancaire désigné pour ce remboursement (virement / banque). Rattachez le remboursement au bon compte dans Trésorerie.';
    }

    res.json({ ...remboursement[0], tresorerie: { mouvement: Boolean(mouvementTresorerie), avertissement: avertissementTresorerie } });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// ==========================================
// EXPORT EXCEL/CSV
// ==========================================

router.get('/export', async (req, res) => {
  try {
    const { format = 'json' } = req.query;
    // L'entreprise vient de la session (avant : lue dans la query, absente
    // en usage normal → parseInt(undefined) = NaN → 500 systématique).
    const entrepriseId = req.entrepriseId || parseInt(req.query.entrepriseId);
    if (!entrepriseId || Number.isNaN(entrepriseId)) {
      return res.status(400).json({ error: 'entrepriseId requis' });
    }

    const dépensesList = await db.query.depenses.findMany({
      where: eq(depenses.entrepriseId, entrepriseId)
    });

    if (format === 'csv') {
      const headers = 'Date,Employé,Catégorie,Montant,Description,Statut,Montant Remboursé\n';
      const rows = dépensesList.map(d =>
        `"${d.dateDepense}","${d.employeId}","${d.categorieId}","${d.montant}","${d.description}","${d.statut}","${d.montantRembourse || 0}"`
      ).join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="dépenses.csv"');
      res.send(headers + rows);
    } else {
      res.json(dépensesList);
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
