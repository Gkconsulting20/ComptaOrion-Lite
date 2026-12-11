// Trésorerie — alimentation par les encaissements (ComptaOrioLite).
//
// Problème (exercice 2026, entreprise test 13) : 1 781 800 FCFA
// encaissés (ventes comptant + paiements de factures à crédit) mais
// AUCUNE ligne dans transactions_tresorerie — le module Trésorerie
// était vide. Deux causes :
//   1. POST /factures/:id/paiement n'écrivait dans
//      transactions_tresorerie que si un compteBancaireId était fourni
//      (et jamais pour les espèces sans compte bancaire) ;
//   2. POST /factures/lite-sale (vente comptant) n'écrivait jamais
//      dans transactions_tresorerie.
// Or transactions_tresorerie.compte_bancaire_id est NOT NULL : un
// encaissement en espèces sans compte bancaire ne pouvait pas y être
// inscrit tel quel.
//
// Correction : tout encaissement de facture passe par
// enregistrerEncaissementTresorerie, qui retrouve ou crée le compte de
// trésorerie « Caisse » de l'entreprise (type 'caisse', lié au compte
// de caisse configuré — défaut 57 — quand il existe) pour les espèces.
// Les chèques restent
// exclus : ils n'alimentent la trésorerie qu'au dépôt
// (POST /cheques-clients/:id/depot). Un virement sans compte bancaire
// désigné n'écrit toujours rien (aucun compte inventé) : l'entreprise
// doit rattacher son compte bancaire.

import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../db.js';
import { comptesBancaires, transactionsTresorerie } from '../schema.js';
import { getCompteByNumero } from './comptabiliteService.js';
import { accountCode, loadAccountingSettings } from './accountingSettings.js';

const NOM_COMPTE_CAISSE = 'Caisse';

/**
 * Compte de trésorerie « Caisse » de l'entreprise (type 'caisse').
 * Créé à la demande, lié au compte de caisse configuré (défaut 57)
 * quand il existe — ce
 * n'est pas un compte comptable inventé, juste le compte de trésorerie
 * qui permet au module Trésorerie d'afficher les espèces.
 */
// Modes qui exigent un compte bancaire désigné quand le réglage
// « exiger un compte bancaire » est actif : tout sauf espèces (caisse
// automatique) et chèque (trésorerie au dépôt/débit).
export function modeExigeCompteBancaire(modePaiement) {
  return Boolean(modePaiement) && !['especes', 'cheque'].includes(modePaiement);
}

// Réglages de comportement de trésorerie, par entreprise (Réglages) :
// - exigerCompteBancaire (défaut non) : virement / mobile money /
//   carte sans compte désigné est refusé au lieu d'être seulement
//   signalé sans mouvement ;
// - bloquerDecouvertBancaire (défaut non) : un décaissement qui
//   rendrait un compte bancaire négatif est refusé. La caisse, elle,
//   ne devient jamais négative, réglage ou non.
// Les routes appellent ce contrôle AVANT toute écriture pour ne pas
// laisser d'enregistrement partiel ; les services ci-dessous le
// répètent en défense en profondeur.
export async function assertTreasuryBehavior({
  entrepriseId,
  montant,
  modePaiement,
  compteBancaireId = null,
  direction = 'decaissement',
  executor = db,
  settings = null,
}) {
  const reglages = settings || await loadAccountingSettings(entrepriseId, executor);
  if (reglages.exigerCompteBancaire && modeExigeCompteBancaire(modePaiement) && !compteBancaireId) {
    throw Object.assign(new Error(
      'Compte bancaire requis : vos réglages exigent de désigner un compte bancaire pour un paiement par virement, mobile money ou carte.',
    ), { status: 400 });
  }
  if (direction === 'decaissement' && reglages.bloquerDecouvertBancaire && compteBancaireId) {
    const [compte] = await executor.select().from(comptesBancaires).where(and(
      eq(comptesBancaires.id, Number(compteBancaireId)),
      eq(comptesBancaires.entrepriseId, entrepriseId),
      eq(comptesBancaires.actif, true),
    )).limit(1);
    if (compte && compte.type !== 'caisse' && Number(compte.soldeActuel || 0) < Number(montant)) {
      throw Object.assign(new Error(
        'Découvert bancaire bloqué : le solde du compte désigné est insuffisant pour ce décaissement (réglage de l’entreprise).',
      ), { status: 400 });
    }
  }
  return reglages;
}

export async function getOrCreateCaisseAccount({ entrepriseId, executor = db, settings = null }) {
  const [existing] = await executor.select().from(comptesBancaires).where(and(
    eq(comptesBancaires.entrepriseId, entrepriseId),
    eq(comptesBancaires.type, 'caisse'),
    eq(comptesBancaires.actif, true),
  )).orderBy(asc(comptesBancaires.id)).limit(1);
  if (existing) return existing;

  const reglages = settings || await loadAccountingSettings(entrepriseId, executor);
  const compteCaisse = await getCompteByNumero(entrepriseId, accountCode(reglages, 'caisse'), executor);
  const [created] = await executor.insert(comptesBancaires).values({
    entrepriseId,
    nomCompte: NOM_COMPTE_CAISSE,
    type: 'caisse',
    compteComptableId: compteCaisse?.id || null,
    soldeInitial: '0',
    soldeActuel: '0',
    actif: true,
  }).returning();
  return created;
}

/**
 * Enregistre un encaissement de facture dans transactions_tresorerie et
 * met à jour le solde du compte. Retourne la transaction créée, ou null
 * quand aucun mouvement n'est enregistré (chèque : dépôt ultérieur ;
 * virement sans compte bancaire désigné).
 */
export async function enregistrerEncaissementTresorerie({
  entrepriseId,
  montant,
  dateTransaction,
  reference,
  numeroPiece,
  modePaiement,
  compteBancaireId = null,
  description,
  categorie = 'Vente',
  tiersNom = null,
  userId = null,
  executor = db,
}) {
  const amount = Math.round(Number(montant) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error("Le montant de l'encaissement doit être positif."), { status: 400 });
  }
  // Un chèque reçu crédite le client mais n'augmente la trésorerie
  // qu'au dépôt (route /cheques-clients/:id/depot).
  if (modePaiement === 'cheque') return null;

  const settings = await assertTreasuryBehavior({
    entrepriseId, montant: amount, modePaiement, compteBancaireId,
    direction: 'encaissement', executor,
  });

  let compte;
  if (compteBancaireId) {
    [compte] = await executor.select().from(comptesBancaires).where(and(
      eq(comptesBancaires.id, Number(compteBancaireId)),
      eq(comptesBancaires.entrepriseId, entrepriseId),
      eq(comptesBancaires.actif, true),
    )).limit(1);
    if (!compte) {
      throw Object.assign(new Error('Compte bancaire introuvable'), { status: 400 });
    }
  } else if (modePaiement === 'especes') {
    compte = await getOrCreateCaisseAccount({ entrepriseId, executor, settings });
  } else {
    // Virement, mobile money, carte sans compte désigné : on n'invente
    // pas de compte bancaire — l'entreprise doit rattacher le sien.
    // (Réglage strict actif : assertTreasuryBehavior a déjà refusé.)
    return null;
  }

  const [transaction] = await executor.insert(transactionsTresorerie).values({
    entrepriseId,
    compteBancaireId: compte.id,
    type: 'encaissement',
    montant: amount.toFixed(2),
    dateTransaction: dateTransaction || new Date().toISOString().slice(0, 10),
    categorie,
    description: description || `Encaissement ${reference || ''}`.trim(),
    tiersNom,
    numeroPiece: numeroPiece || reference || null,
    modePaiement,
    userId,
  }).returning();

  await executor.update(comptesBancaires).set({
    soldeActuel: sql`${comptesBancaires.soldeActuel} + ${amount.toFixed(2)}`,
    updatedAt: new Date(),
  }).where(and(
    eq(comptesBancaires.id, compte.id),
    eq(comptesBancaires.entrepriseId, entrepriseId),
  ));

  return transaction;
}

/**
 * Enregistre un décaissement dans transactions_tresorerie et met à jour
 * le solde du compte (miroir des encaissements, côté sorties).
 *
 * Lacune comblée : les remboursements de dépenses (D 421 / C 57) et les
 * dépenses directes Lite (D charge / C 57) sortaient de la caisse sans
 * jamais alimenter le module Trésorerie — comme les encaissements avant
 * le correctif 79c0f51. Mêmes règles que les encaissements :
 * - espèces → compte « Caisse » (créé si besoin, lié au compte de
 *   caisse configuré, défaut 57) ;
 * - compte bancaire désigné → ce compte ;
 * - virement / mobile money / carte sans compte désigné → rien n'est
 *   écrit (aucun compte inventé) ;
 * - chèque → rien n'est écrit (la sortie n'est comptée qu'au débit).
 *
 * Déduplication : un décaissement est identifié par son numeroPiece
 * (ex. RMB-12, LITE-EXP-45). Si un décaissement existe déjà pour cette
 * pièce, il est retourné tel quel — un rejeu (réessai réseau, double
 * clic) ne crée pas de doublon et ne décrémente pas le solde deux fois.
 *
 * Garde-fou caisse (bug H) : un décaissement est refusé (erreur 400)
 * quand le solde de la caisse est insuffisant — la caisse ne devient
 * jamais négative. Pour les comptes bancaires, c'est le réglage
 * « bloquer le découvert bancaire » de l'entreprise (défaut : non,
 * découvert autorisé comme avant).
 */
export async function enregistrerDecaissementTresorerie({
  entrepriseId,
  montant,
  dateTransaction,
  reference,
  numeroPiece,
  modePaiement,
  compteBancaireId = null,
  description,
  categorie = 'Dépense',
  tiersNom = null,
  userId = null,
  executor = db,
}) {
  const amount = Math.round(Number(montant) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('Le montant du décaissement doit être positif.'), { status: 400 });
  }
  if (modePaiement === 'cheque') return null;

  const piece = numeroPiece || reference || null;
  if (piece) {
    const [existing] = await executor.select().from(transactionsTresorerie).where(and(
      eq(transactionsTresorerie.entrepriseId, entrepriseId),
      eq(transactionsTresorerie.type, 'decaissement'),
      eq(transactionsTresorerie.numeroPiece, piece),
    )).limit(1);
    if (existing) return existing;
  }

  const settings = await assertTreasuryBehavior({
    entrepriseId, montant: amount, modePaiement, compteBancaireId,
    direction: 'decaissement', executor,
  });

  let compte;
  if (compteBancaireId) {
    [compte] = await executor.select().from(comptesBancaires).where(and(
      eq(comptesBancaires.id, Number(compteBancaireId)),
      eq(comptesBancaires.entrepriseId, entrepriseId),
      eq(comptesBancaires.actif, true),
    )).limit(1);
    if (!compte) {
      throw Object.assign(new Error('Compte bancaire introuvable'), { status: 400 });
    }
  } else if (modePaiement === 'especes') {
    compte = await getOrCreateCaisseAccount({ entrepriseId, executor, settings });
  } else {
    // Virement, mobile money, carte sans compte désigné : on n'invente
    // pas de compte bancaire — l'entreprise doit rattacher le sien.
    // (Réglage strict actif : assertTreasuryBehavior a déjà refusé.)
    return null;
  }

  // Garde-fou caisse (bug H) : la caisse ne peut pas devenir négative.
  // La mise à jour du solde est faite D'ABORD, conditionnée au solde
  // suffisant — atomique en base : si 0 ligne est affectée, le solde est
  // insuffisant et aucun mouvement n'est inséré (pas d'orphelin).
  // Même garde atomique pour un compte bancaire quand le réglage
  // « bloquer le découvert bancaire » est actif.
  const gardeDecouvert = compte.type === 'caisse' || settings.bloquerDecouvertBancaire;
  if (gardeDecouvert) {
    const [updated] = await executor.update(comptesBancaires).set({
      soldeActuel: sql`${comptesBancaires.soldeActuel} - ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(and(
      eq(comptesBancaires.id, compte.id),
      eq(comptesBancaires.entrepriseId, entrepriseId),
      sql`${comptesBancaires.soldeActuel} >= ${amount.toFixed(2)}`,
    )).returning({ id: comptesBancaires.id });
    if (!updated) {
      throw Object.assign(new Error(compte.type === 'caisse'
        ? 'Solde de caisse insuffisant : enregistrez d’abord le solde d’ouverture ou un encaissement.'
        : 'Découvert bancaire bloqué : le solde du compte désigné est insuffisant pour ce décaissement (réglage de l’entreprise).'), { status: 400 });
    }
  } else {
    await executor.update(comptesBancaires).set({
      soldeActuel: sql`${comptesBancaires.soldeActuel} - ${amount.toFixed(2)}`,
      updatedAt: new Date(),
    }).where(and(
      eq(comptesBancaires.id, compte.id),
      eq(comptesBancaires.entrepriseId, entrepriseId),
    ));
  }

  const [transaction] = await executor.insert(transactionsTresorerie).values({
    entrepriseId,
    compteBancaireId: compte.id,
    type: 'decaissement',
    montant: amount.toFixed(2),
    dateTransaction: dateTransaction || new Date().toISOString().slice(0, 10),
    categorie,
    description: description || `Décaissement ${reference || ''}`.trim(),
    tiersNom,
    numeroPiece: piece,
    modePaiement,
    userId,
  }).returning();

  return transaction;
}
