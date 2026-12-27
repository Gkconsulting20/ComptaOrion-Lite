import express from 'express';
import { db } from '../db.js';
import {
  auditLogs,
  comptesComptables,
  ecritures,
  journaux,
  lignesEcritures,
} from '../schema.js';
import { and, eq, gte, like, lte } from 'drizzle-orm';
import {
  analyserCloture,
  chargerEcrituresCloture,
  executerClotureExercice,
  lignesInversees,
  prochaineSequence,
} from '../services/clotureService.js';
import { accountCode, accountResultType, loadAccountingSettings } from '../services/accountingSettings.js';

// Clôture d'exercice (ComptaOrioLite) — extrait verbatim de
// routes/comptabilite.js, qui n'est pas monté dans app.js. Ce routeur est
// monté dans app.js sous /api, donc :
//   GET  /api/cloture-exercice/preview?annee=2025
//   POST /api/cloture-exercice { annee }
// Lite est services uniquement : la clôture ne touche que le grand livre
// (comptes, écritures, lignes, journaux OD/AN, audit) — aucune table de
// stock, aucun achat, aucune TVA. Le résultat est reporté sur le compte
// de résultat configuré (défauts 120 bénéfice / 129 perte) et le bilan
// d'ouverture AN-{année+1} reprend les soldes.
// Réouverture (POST /api/cloture-exercice/:annee/reouverture) : contrepasse
// la clôture et l'ouverture (mêmes montants, sens inversés), comme
// ComptaOrion. Garde contre la double clôture : un exercice déjà clôturé
// (et non réouvert) est refusé en 409 ; après réouverture, une nouvelle
// clôture est autorisée avec le numéro de séquence suivant (CLO-...-002).
// Lite n'a pas de table clotures_exercices : l'état (clôturé / réouvert)
// est déduit des écritures elles-mêmes (numéro CLO-... et contrepassation
// REOUVERTURE-CLOTURE-...).

const router = express.Router();

// ==========================================
// CLÔTURE D'EXERCICE
// ==========================================

// Prévisualisation de la clôture (sans exécution)
router.get('/cloture-exercice/preview', async (req, res) => {
  try {
    const entrepriseId = req.entrepriseId;
    const { annee } = req.query;

    if (!entrepriseId) {
      return res.status(401).json({ error: 'Authentification requise' });
    }
    if (!/^\d{4}$/.test(String(annee || ''))) {
      return res.status(400).json({ error: 'Année invalide (format AAAA)' });
    }

    const dateDebut = `${annee}-01-01`;
    const dateFin = `${annee}-12-31`;

    // Récupérer tous les comptes
    const comptesData = await db.query.comptesComptables.findMany({
      where: eq(comptesComptables.entrepriseId, entrepriseId)
    });

    // Récupérer les lignes d'écritures de l'exercice
    const conditions = [
      eq(ecritures.entrepriseId, entrepriseId),
      gte(ecritures.dateEcriture, new Date(dateDebut)),
      lte(ecritures.dateEcriture, new Date(dateFin))
    ];

    const ecrituresData = await db
      .select({ id: ecritures.id })
      .from(ecritures)
      .where(and(...conditions));

    const ecritureIds = ecrituresData.map(e => e.id);

    // Calculer les soldes par compte
    const soldesMap = {};
    if (ecritureIds.length > 0) {
      const lignesData = await db
        .select({
          compteComptableId: lignesEcritures.compteComptableId,
          debit: lignesEcritures.debit,
          credit: lignesEcritures.credit
        })
        .from(lignesEcritures)
        .where(eq(lignesEcritures.entrepriseId, entrepriseId));

      // Filtrer les lignes qui correspondent aux écritures de l'exercice
      const ecritureIdsSet = new Set(ecritureIds);
      const lignesExercice = await db
        .select({
          compteComptableId: lignesEcritures.compteComptableId,
          debit: lignesEcritures.debit,
          credit: lignesEcritures.credit,
          ecritureId: lignesEcritures.ecritureId
        })
        .from(lignesEcritures)
        .where(eq(lignesEcritures.entrepriseId, entrepriseId));

      lignesExercice.forEach(l => {
        if (ecritureIdsSet.has(l.ecritureId)) {
          const compteId = l.compteComptableId;
          if (!soldesMap[compteId]) soldesMap[compteId] = 0;
          soldesMap[compteId] += parseFloat(l.debit || 0) - parseFloat(l.credit || 0);
        }
      });
    }

    // Séparer comptes de résultat et comptes de bilan
    const comptesResultat = { charges: [], produits: [] };
    const comptesBilan = [];
    let totalCharges = 0;
    let totalProduits = 0;

    const settings = await loadAccountingSettings(entrepriseId, db);
    comptesData.forEach(compte => {
      const solde = soldesMap[compte.id] || 0;
      if (solde === 0) return;

      const classe = compte.numero.charAt(0);
      const typeResultat = accountResultType(settings, compte.numero);

      if (typeResultat === 'charge') {
        // Charges (solde débiteur)
        comptesResultat.charges.push({
          numero: compte.numero,
          nom: compte.nom,
          solde: Math.abs(solde)
        });
        totalCharges += Math.abs(solde);
      } else if (typeResultat === 'produit') {
        // Produits (solde créditeur)
        comptesResultat.produits.push({
          numero: compte.numero,
          nom: compte.nom,
          solde: Math.abs(solde)
        });
        totalProduits += Math.abs(solde);
      } else if (['1', '2', '3', '4', '5'].includes(classe)) {
        // Comptes de bilan
        comptesBilan.push({
          numero: compte.numero,
          nom: compte.nom,
          solde: solde
        });
      }
    });

    const resultatNet = totalProduits - totalCharges;

    res.json({
      annee: parseInt(annee),
      comptesResultat: {
        charges: comptesResultat.charges.sort((a, b) => a.numero.localeCompare(b.numero)),
        produits: comptesResultat.produits.sort((a, b) => a.numero.localeCompare(b.numero)),
        totalCharges,
        totalProduits
      },
      resultatNet,
      typeResultat: resultatNet >= 0 ? 'benefice' : 'perte',
      compteResultat: accountCode(settings, resultatNet >= 0 ? 'resultatBenefice' : 'resultatPerte'),
      comptesBilan: comptesBilan.sort((a, b) => a.numero.localeCompare(b.numero)),
      message: resultatNet >= 0 
        ? `Bénéfice de ${resultatNet.toLocaleString('fr-FR')} XOF à reporter sur le compte ${accountCode(settings, 'resultatBenefice')}`
        : `Perte de ${Math.abs(resultatNet).toLocaleString('fr-FR')} XOF à reporter sur le compte ${accountCode(settings, 'resultatPerte')}`
    });
  } catch (error) {
    console.error('Erreur preview clôture:', error);
    res.status(500).json({ error: error.message });
  }
});

// Exécution de la clôture d'exercice — déléguée au service partagé
// (services/clotureService.js), aussi utilisé par le seed de la démo.
router.post('/cloture-exercice', async (req, res) => {
  try {
    const entrepriseId = req.entrepriseId;
    const { annee } = req.body;

    if (!entrepriseId) {
      return res.status(401).json({ error: 'Authentification requise' });
    }
    if (!/^\d{4}$/.test(String(annee || ''))) {
      return res.status(400).json({ error: 'Année invalide (format AAAA)' });
    }

    const details = await executerClotureExercice({
      entrepriseId,
      annee,
      userId: req.userId,
    });
    return res.json({
      success: true,
      message: `Exercice ${annee} clôturé avec succès`,
      details,
    });
  } catch (error) {
    if (error?.status === 409) return res.status(409).json({ error: error.message });
    if (error?.status === 400) return res.status(400).json({ error: error.message });
    console.error('Erreur clôture exercice:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================
// RÉOUVERTURE D'EXERCICE
// ==========================================

// Réouverture d'un exercice clôturé : contrepasse l'écriture de clôture
// et l'écriture d'ouverture (mêmes montants, sens inversés), comme
// ComptaOrion (route POST /cloture-exercice/:annee/reouverture). Les deux
// contrepassations sont créées en une seule transaction. Après réouverture,
// une nouvelle clôture du même exercice est autorisée (séquence suivante).
router.post('/cloture-exercice/:annee/reouverture', async (req, res) => {
  try {
    const entrepriseId = req.entrepriseId;
    const { annee } = req.params;
    const motif = String(req.body?.motif || '').trim();

    if (!entrepriseId) {
      return res.status(401).json({ error: 'Authentification requise' });
    }
    if (!/^\d{4}$/.test(String(annee || ''))) {
      return res.status(400).json({ error: 'Année invalide (format AAAA)' });
    }
    if (motif.length < 10 || motif.length > 500) {
      return res.status(400).json({ error: 'Indiquez un motif de réouverture de 10 à 500 caractères.' });
    }

    const dateClotureStr = `${annee}-12-31`;
    const dateOuvertureStr = `${parseInt(annee) + 1}-01-01`;

    // Retrouver la dernière clôture de l'exercice
    const { entreesClo, entreesAn } = await chargerEcrituresCloture(db, entrepriseId, annee);
    const { derniere, sequence, estContrepassee } = analyserCloture(entreesClo, annee);
    if (!derniere) {
      return res.status(404).json({ error: `L'exercice ${annee} n'a jamais été clôturé.` });
    }
    if (estContrepassee) {
      return res.status(409).json({ error: `L'exercice ${annee} a déjà été réouvert.` });
    }

    // Retrouver l'écriture d'ouverture de la même séquence
    const suffixe = String(sequence).padStart(3, '0');
    const numeroOuverture = `AN-${parseInt(annee) + 1}-${suffixe}`;
    const ouverture = (entreesAn || []).find((e) => e.numeroEcriture === numeroOuverture);
    if (!ouverture) {
      return res.status(500).json({ error: `Écriture d'ouverture ${numeroOuverture} introuvable : clôture incohérente.` });
    }

    // Charger les lignes des deux écritures à contrepasser
    const lignesCloture = await db.select().from(lignesEcritures)
      .where(eq(lignesEcritures.ecritureId, derniere.id));
    const lignesOuverture = await db.select().from(lignesEcritures)
      .where(eq(lignesEcritures.ecritureId, ouverture.id));

    // Journaux OD et AN
    const journalOD = await db.query.journaux.findFirst({
      where: and(
        eq(journaux.entrepriseId, entrepriseId),
        eq(journaux.code, 'OD')
      )
    });
    if (!journalOD) {
      return res.status(400).json({ error: 'Journal OD non trouvé' });
    }
    const journalAN = await db.query.journaux.findFirst({
      where: and(
        eq(journaux.entrepriseId, entrepriseId),
        eq(journaux.code, 'AN')
      )
    });
    if (!journalAN) {
      return res.status(400).json({ error: 'Journal AN non trouvé' });
    }

    const numeroContrepassationCloture = `CLO-${annee}-${suffixe}-R`;
    const numeroContrepassationOuverture = `AN-${parseInt(annee) + 1}-${suffixe}-R`;

    await db.transaction(async (tx) => {
      // 1. Contrepassation de la clôture (mêmes montants, sens inversés)
      const [contreCloture] = await tx.insert(ecritures).values({
        entrepriseId,
        journalId: journalOD.id,
        numeroEcriture: numeroContrepassationCloture,
        dateEcriture: new Date(dateClotureStr),
        libelle: `Contrepassation de la clôture de l'exercice ${annee}`,
        numeroPiece: `REOUVERTURE-CLOTURE-${annee}-R${sequence}`,
        valide: true
      }).returning();
      const lignesContreCloture = lignesInversees(lignesCloture, contreCloture.id, entrepriseId);
      if (lignesContreCloture.length > 0) {
        await tx.insert(lignesEcritures).values(lignesContreCloture);
      }

      // 2. Contrepassation de l'ouverture (mêmes montants, sens inversés)
      const [contreOuverture] = await tx.insert(ecritures).values({
        entrepriseId,
        journalId: journalAN.id,
        numeroEcriture: numeroContrepassationOuverture,
        dateEcriture: new Date(dateOuvertureStr),
        libelle: `Contrepassation de l'ouverture de l'exercice ${parseInt(annee) + 1}`,
        numeroPiece: `REOUVERTURE-OUVERTURE-${annee}-R${sequence}`,
        valide: true
      }).returning();
      const lignesContreOuverture = lignesInversees(lignesOuverture, contreOuverture.id, entrepriseId);
      if (lignesContreOuverture.length > 0) {
        await tx.insert(lignesEcritures).values(lignesContreOuverture);
      }

      // 3. Audit
      await tx.insert(auditLogs).values({
        entrepriseId,
        userId: req.userId,
        action: 'REOUVERTURE_EXERCICE',
        tableName: 'ecritures',
        recordId: derniere.id,
        description: `Réouverture de l'exercice ${annee}: ${motif}`,
        nouvelleValeur: JSON.stringify({
          annee,
          motif,
          sequence,
          ecritureContrepassationCloture: numeroContrepassationCloture,
          ecritureContrepassationOuverture: numeroContrepassationOuverture
        })
      });
    });

    res.json({
      success: true,
      message: `Exercice ${annee} réouvert. Les écritures de clôture et d'ouverture ont été contrepassées.`,
      details: {
        exercice: parseInt(annee),
        sequence,
        motif,
        ecritureContrepassationCloture: numeroContrepassationCloture,
        ecritureContrepassationOuverture: numeroContrepassationOuverture
      }
    });
  } catch (error) {
    console.error('Erreur réouverture exercice:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
