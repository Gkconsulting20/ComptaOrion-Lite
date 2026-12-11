// Clôture d'exercice — service partagé (ComptaOrioLite, services uniquement).
//
// Extrait verbatim de routes/cloture-exercice.js (POST /cloture-exercice) :
// la route délègue à executerClotureExercice, et le seed de la démo
// l'appelle aussi (exercice 2025 clôturé à la fin du seed, décembre 2026).
// Une seule implémentation, deux appelants — pas de duplication.
// La clôture ne touche que le grand livre (comptes, écritures, lignes,
// journaux OD/AN, audit) : aucune table de stock, aucun achat, aucune TVA.
// Le résultat est reporté sur le compte de résultat configuré par
// l'entreprise (défauts 120 bénéfice / 129 perte) et le bilan
// d'ouverture AN-{année+1} reprend les soldes.
// Lite n'a pas de table clotures_exercices : l'état (clôturé / réouvert)
// est déduit des écritures elles-mêmes (numéro CLO-... et contrepassation
// REOUVERTURE-CLOTURE-...).

import { and, eq, gte, like, lte } from 'drizzle-orm';
import { db } from '../db.js';
import {
  auditLogs,
  comptesComptables,
  ecritures,
  journaux,
  lignesEcritures,
} from '../schema.js';
import { accountCode, accountResultType, loadAccountingSettings } from './accountingSettings.js';

// Extrait la séquence numérique d'un numéro d'écriture (ex. CLO-2025-001
// → 1). Retourne null si le numéro n'est pas de la forme PREFIXE-AAAA-NNN
// (les contrepassations CLO-...-001-R sont donc ignorées).
export function sequenceDepuisNumero(numero, prefixe, annee) {
  const m = new RegExp(`^${prefixe}-(\\d{4})-(\\d+)$`).exec(numero || '');
  if (!m || Number(m[1]) !== Number(annee)) return null;
  return Number(m[2]);
}

// Charge les écritures de clôture (CLO-{annee}-*) et d'ouverture
// (AN-{annee+1}-*) de l'entreprise, y compris les contrepassations.
export async function chargerEcrituresCloture(executor, entrepriseId, annee) {
  const entreesClo = await executor.select().from(ecritures).where(and(
    eq(ecritures.entrepriseId, entrepriseId),
    like(ecritures.numeroEcriture, `CLO-${annee}-%`),
  ));
  const entreesAn = await executor.select().from(ecritures).where(and(
    eq(ecritures.entrepriseId, entrepriseId),
    like(ecritures.numeroEcriture, `AN-${parseInt(annee) + 1}-%`),
  ));
  return { entreesClo, entreesAn };
}

// Analyse les écritures de clôture d'un exercice : retrouve la dernière
// clôture (séquence la plus haute) et indique si elle a été contrepassée
// (réouverte). Retourne { derniere, sequence, estContrepassee }.
export function analyserCloture(entreesClo, annee) {
  let derniere = null;
  let sequence = 0;
  for (const e of entreesClo || []) {
    const seq = sequenceDepuisNumero(e.numeroEcriture, 'CLO', annee);
    if (seq !== null && seq > sequence) {
      sequence = seq;
      derniere = e;
    }
  }
  if (!derniere) return { derniere: null, sequence: 0, estContrepassee: false };
  const suffixe = String(sequence).padStart(3, '0');
  const estContrepassee = (entreesClo || []).some((e) =>
    e.numeroPiece === `REOUVERTURE-CLOTURE-${annee}-R${sequence}` ||
    e.numeroEcriture === `CLO-${annee}-${suffixe}-R`,
  );
  return { derniere, sequence, estContrepassee };
}

// Prochaine séquence à utiliser pour une (ré-)clôture : la plus haute
// séquence déjà utilisée (clôture ou ouverture, même contrepassée) + 1.
// Première clôture → 1 ; après réouverture d'une clôture -001 → 2.
export function prochaineSequence(entreesClo, entreesAn, annee) {
  let max = 0;
  for (const e of entreesClo || []) {
    const seq = sequenceDepuisNumero(e.numeroEcriture, 'CLO', annee);
    if (seq !== null) max = Math.max(max, seq);
  }
  for (const e of entreesAn || []) {
    const seq = sequenceDepuisNumero(e.numeroEcriture, 'AN', parseInt(annee) + 1);
    if (seq !== null) max = Math.max(max, seq);
  }
  return max + 1;
}

// Inverse les lignes d'une écriture (débit ↔ crédit) pour une contrepassation.
export function lignesInversees(lignes, ecritureId, entrepriseId) {
  return (lignes || []).map((l) => ({
    entrepriseId,
    ecritureId,
    compteComptableId: l.compteComptableId,
    debit: l.credit || '0',
    credit: l.debit || '0',
    libelle: `Contrepassation - ${l.libelle || ''}`.trim(),
  }));
}

function fail(message, status) {
  return Object.assign(new Error(message), { status });
}

// Exécution de la clôture d'exercice.
// Lève une erreur 409 si l'exercice est déjà clôturé (et non réouvert),
// 400 si l'année est absente ou si un journal OD/AN est introuvable.
// Retourne les détails (résultat, numéros d'écritures, totaux).
export async function executerClotureExercice({ entrepriseId, annee, userId = null, executor = db } = {}) {
  if (!entrepriseId) throw fail('Authentification requise', 401);
  if (!annee) throw fail('Année requise', 400);

  const dateDebut = `${annee}-01-01`;
  const dateFin = `${annee}-12-31`;
  const dateClotureStr = `${annee}-12-31`;
  const dateOuvertureStr = `${parseInt(annee) + 1}-01-01`;

  // Garde contre la double clôture : un exercice déjà clôturé (et non
  // réouvert) ne peut pas être clôturé une seconde fois.
  const { entreesClo, entreesAn } = await chargerEcrituresCloture(executor, entrepriseId, annee);
  const { derniere: derniereCloture, estContrepassee } = analyserCloture(entreesClo, annee);
  if (derniereCloture && !estContrepassee) {
    throw fail(`Exercice ${annee} déjà clôturé`, 409);
  }
  // Numérotation : 001 pour la première clôture, séquence suivante après
  // une réouverture (la clôture -001, même contrepassée, ne doit pas être
  // réutilisée).
  const sequence = prochaineSequence(entreesClo, entreesAn, annee);
  const suffixe = String(sequence).padStart(3, '0');
  const numeroEcritureCloture = `CLO-${annee}-${suffixe}`;
  const numeroEcritureOuverture = `AN-${parseInt(annee) + 1}-${suffixe}`;
  const numeroPieceCloture = sequence > 1 ? `CLOTURE-${annee}-${sequence}` : `CLOTURE-${annee}`;
  const numeroPieceOuverture = sequence > 1 ? `OUVERTURE-${parseInt(annee) + 1}-${sequence}` : `OUVERTURE-${parseInt(annee) + 1}`;

  // Récupérer tous les comptes
  const comptesData = await executor.query.comptesComptables.findMany({
    where: eq(comptesComptables.entrepriseId, entrepriseId),
  });

  const comptesMap = {};
  comptesData.forEach((c) => {
    comptesMap[c.numero] = c;
  });

  // Récupérer les écritures de l'exercice
  const ecrituresData = await executor
    .select({ id: ecritures.id })
    .from(ecritures)
    .where(and(
      eq(ecritures.entrepriseId, entrepriseId),
      gte(ecritures.dateEcriture, new Date(dateDebut)),
      lte(ecritures.dateEcriture, new Date(dateFin)),
    ));

  const ecritureIds = ecrituresData.map((e) => e.id);
  const ecritureIdsSet = new Set(ecritureIds);

  // Calculer les soldes par compte
  const soldesMap = {};
  const lignesExercice = await executor
    .select({
      compteComptableId: lignesEcritures.compteComptableId,
      debit: lignesEcritures.debit,
      credit: lignesEcritures.credit,
      ecritureId: lignesEcritures.ecritureId,
    })
    .from(lignesEcritures)
    .where(eq(lignesEcritures.entrepriseId, entrepriseId));

  lignesExercice.forEach((l) => {
    if (ecritureIdsSet.has(l.ecritureId)) {
      const compteId = l.compteComptableId;
      if (!soldesMap[compteId]) soldesMap[compteId] = 0;
      soldesMap[compteId] += parseFloat(l.debit || 0) - parseFloat(l.credit || 0);
    }
  });

  // Séparer les comptes - Conserver le signe réel du solde
  // Solde = Débit - Crédit
  // Charges (classe 6): normalement solde positif (débiteur)
  // Produits (classe 7): normalement solde négatif (créditeur)
  let totalCharges = 0;
  let totalProduits = 0;
  const comptesResultat = []; // Tous les comptes de résultat avec leur solde réel
  const comptesBilan = [];

  const settings = await loadAccountingSettings(entrepriseId, executor);
  comptesData.forEach((compte) => {
    const solde = soldesMap[compte.id] || 0;
    if (solde === 0) return;

    const classe = compte.numero.charAt(0);
    // Compte de charge/produit configuré hors classes 6/7 : il reste
    // un compte de résultat à clôturer.
    const typeResultat = accountResultType(settings, compte.numero);

    if (typeResultat) {
      // Comptes de résultat - conserver le signe réel
      comptesResultat.push({ compte, solde });
      if (classe === '6') {
        // Charges: solde positif = débit, donc on ajoute à totalCharges
        totalCharges += solde > 0 ? solde : 0;
        totalProduits += solde < 0 ? Math.abs(solde) : 0; // Charge créditeur exceptionnel = produit
      } else {
        // Produits: solde négatif = crédit, donc on prend la valeur absolue
        totalProduits += solde < 0 ? Math.abs(solde) : 0;
        totalCharges += solde > 0 ? solde : 0; // Produit débiteur exceptionnel = charge
      }
    } else if (['1', '2', '3', '4', '5'].includes(classe)) {
      comptesBilan.push({ compte, solde });
    }
  });

  const resultatNet = totalProduits - totalCharges;
  const estBenefice = resultatNet >= 0;
  const compteResultatNumero = accountCode(settings, estBenefice ? 'resultatBenefice' : 'resultatPerte');

  // Récupérer le journal OD (Opérations Diverses)
  const journalOD = await executor.query.journaux.findFirst({
    where: and(
      eq(journaux.entrepriseId, entrepriseId),
      eq(journaux.code, 'OD'),
    ),
  });

  if (!journalOD) {
    throw fail('Journal OD non trouvé', 400);
  }

  // Récupérer le journal AN (À Nouveau)
  const journalAN = await executor.query.journaux.findFirst({
    where: and(
      eq(journaux.entrepriseId, entrepriseId),
      eq(journaux.code, 'AN'),
    ),
  });

  if (!journalAN) {
    throw fail('Journal AN non trouvé', 400);
  }

  // Vérifier/créer le compte de résultat
  let compteResultat = comptesMap[compteResultatNumero];
  if (!compteResultat) {
    const [newCompte] = await executor.insert(comptesComptables).values({
      entrepriseId,
      numero: compteResultatNumero,
      nom: estBenefice ? "Résultat de l'exercice (bénéfice)" : "Résultat de l'exercice (perte)",
      type: 'detail',
      categorie: 'Capitaux propres',
      actif: true,
    }).returning();
    compteResultat = newCompte;
  }

  // ==========================================
  // 1. ÉCRITURE DE CLÔTURE DES COMPTES DE RÉSULTAT
  // ==========================================
  const [ecritureCloture] = await executor.insert(ecritures).values({
    entrepriseId,
    journalId: journalOD.id,
    numeroEcriture: numeroEcritureCloture,
    dateEcriture: new Date(dateClotureStr),
    libelle: `Clôture des comptes de résultat exercice ${annee}`,
    numeroPiece: numeroPieceCloture,
    valide: true,
  }).returning();

  const lignesCloture = [];
  let totalDebitCloture = 0;
  let totalCreditCloture = 0;

  // Solder tous les comptes de résultat en inversant leur solde
  // Si solde > 0 (débiteur), on crédite pour solder
  // Si solde < 0 (créditeur), on débite pour solder
  for (const { compte, solde } of comptesResultat) {
    if (solde > 0) {
      // Solde débiteur → crédit pour solder
      lignesCloture.push({
        entrepriseId,
        ecritureId: ecritureCloture.id,
        compteComptableId: compte.id,
        debit: '0',
        credit: solde.toString(),
        libelle: `Solde compte ${compte.numero} - ${compte.nom}`,
      });
      totalCreditCloture += solde;
    } else {
      // Solde créditeur → débit pour solder
      lignesCloture.push({
        entrepriseId,
        ecritureId: ecritureCloture.id,
        compteComptableId: compte.id,
        debit: Math.abs(solde).toString(),
        credit: '0',
        libelle: `Solde compte ${compte.numero} - ${compte.nom}`,
      });
      totalDebitCloture += Math.abs(solde);
    }
  }

  // Reporter le résultat sur le compte de résultat configuré
  // Le résultat équilibre l'écriture de clôture
  const differenceResultat = totalCreditCloture - totalDebitCloture;
  if (differenceResultat >= 0) {
    // Plus de crédits que de débits = bénéfice → débit du résultat pour équilibrer
    lignesCloture.push({
      entrepriseId,
      ecritureId: ecritureCloture.id,
      compteComptableId: compteResultat.id,
      debit: differenceResultat.toString(),
      credit: '0',
      libelle: `Résultat de l'exercice ${annee}`,
    });
    totalDebitCloture += differenceResultat;
  } else {
    // Plus de débits que de crédits = perte → crédit du résultat pour équilibrer
    lignesCloture.push({
      entrepriseId,
      ecritureId: ecritureCloture.id,
      compteComptableId: compteResultat.id,
      debit: '0',
      credit: Math.abs(differenceResultat).toString(),
      libelle: `Résultat de l'exercice ${annee}`,
    });
    totalCreditCloture += Math.abs(differenceResultat);
  }

  // Validation: l'écriture de clôture doit être équilibrée
  if (Math.abs(totalDebitCloture - totalCreditCloture) > 0.01) {
    throw new Error(`Écriture de clôture non équilibrée: Débit=${totalDebitCloture}, Crédit=${totalCreditCloture}`);
  }

  // Insérer les lignes de clôture
  await executor.insert(lignesEcritures).values(lignesCloture);

  // ==========================================
  // 2. ÉCRITURE D'OUVERTURE DU NOUVEL EXERCICE
  // ==========================================
  // Calculer les nouveaux soldes de bilan (incluant le résultat)
  const soldesBilanFinaux = {};
  comptesBilan.forEach(({ compte, solde }) => {
    soldesBilanFinaux[compte.id] = { compte, solde };
  });

  // Ajouter le résultat au bilan
  // Le compte de résultat configuré a été mouvementé dans l'écriture de clôture
  // Pour le bilan d'ouverture, on reporte ce solde
  if (compteResultat) {
    if (!soldesBilanFinaux[compteResultat.id]) {
      soldesBilanFinaux[compteResultat.id] = { compte: compteResultat, solde: 0 };
    }
    // differenceResultat = charges − produits = −résultatNet :
    // bénéfice → differenceResultat < 0 → le report est créditeur (passif) ;
    // perte → differenceResultat > 0 → le report est débiteur (actif).
    soldesBilanFinaux[compteResultat.id].solde += differenceResultat;
  }

  const [ecritureOuverture] = await executor.insert(ecritures).values({
    entrepriseId,
    journalId: journalAN.id,
    numeroEcriture: numeroEcritureOuverture,
    dateEcriture: new Date(dateOuvertureStr),
    libelle: `Bilan d'ouverture exercice ${parseInt(annee) + 1}`,
    numeroPiece: numeroPieceOuverture,
    valide: true,
  }).returning();

  const lignesOuverture = [];
  let totalDebitOuverture = 0;
  let totalCreditOuverture = 0;

  Object.values(soldesBilanFinaux).forEach(({ compte, solde }) => {
    if (solde === 0) return;

    if (solde > 0) {
      // Solde débiteur
      lignesOuverture.push({
        entrepriseId,
        ecritureId: ecritureOuverture.id,
        compteComptableId: compte.id,
        debit: solde.toString(),
        credit: '0',
        libelle: `Report à nouveau ${compte.numero}`,
      });
      totalDebitOuverture += solde;
    } else {
      // Solde créditeur
      lignesOuverture.push({
        entrepriseId,
        ecritureId: ecritureOuverture.id,
        compteComptableId: compte.id,
        debit: '0',
        credit: Math.abs(solde).toString(),
        libelle: `Report à nouveau ${compte.numero}`,
      });
      totalCreditOuverture += Math.abs(solde);
    }
  });

  // Validation: l'écriture d'ouverture doit être équilibrée
  if (Math.abs(totalDebitOuverture - totalCreditOuverture) > 1) {
    throw new Error(`Écriture d'ouverture non équilibrée: Débit=${totalDebitOuverture.toLocaleString('fr-FR')}, Crédit=${totalCreditOuverture.toLocaleString('fr-FR')}`);
  }

  // Insérer les lignes d'ouverture
  if (lignesOuverture.length > 0) {
    await executor.insert(lignesEcritures).values(lignesOuverture);
  }

  // Enregistrer dans l'audit log (colonnes conformes au schéma audit_logs :
  // tableName / recordId / description / nouvelleValeur — entite, entiteId
  // et details n'existent pas et faisaient planter l'exécution après la
  // création des écritures CLO/AN, ce qui bloquait ensuite toute nouvelle
  // tentative via la garde anti-double-clôture)
  await executor.insert(auditLogs).values({
    entrepriseId,
    userId,
    action: 'CLOTURE_EXERCICE',
    tableName: 'ecritures',
    recordId: ecritureCloture.id,
    description: `Clôture de l'exercice ${annee} : ${estBenefice ? 'bénéfice' : 'perte'} de ${Math.abs(resultatNet).toLocaleString('fr-FR')} FCFA, résultat reporté en ${compteResultatNumero}`,
    nouvelleValeur: JSON.stringify({
      annee,
      resultatNet,
      typeResultat: estBenefice ? 'benefice' : 'perte',
      compteResultat: compteResultatNumero,
      ecritureCloture: numeroEcritureCloture,
      ecritureOuverture: numeroEcritureOuverture,
    }),
  });

  return {
    annee: parseInt(annee),
    resultatNet,
    typeResultat: estBenefice ? 'benefice' : 'perte',
    compteResultat: compteResultatNumero,
    ecritureCloture: {
      numero: numeroEcritureCloture,
      lignes: lignesCloture.length,
    },
    ecritureOuverture: {
      numero: numeroEcritureOuverture,
      lignes: lignesOuverture.length,
      totalDebit: totalDebitOuverture,
      totalCredit: totalCreditOuverture,
    },
  };
}
