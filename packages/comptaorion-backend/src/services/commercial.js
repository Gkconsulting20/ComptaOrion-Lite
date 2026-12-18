// ============================================================
// PORTAIL COMMERCIAL — code court, état des commissions, schéma
// ============================================================
// Règles (Cap, 18 déc. 2026) :
// - Chaque commercial a un code court dicible au téléphone, en plus
//   de son lien de parrainage. Saisi à l'inscription d'essai, il
//   rattache automatiquement le client au commercial. Code invalide
//   ou commercial désactivé : erreur claire, aucun rattachement.
// - Commission de 10 % figée, acquise seulement quand le client a
//   réellement payé : « à venir » (abonnement créé, paiement non
//   confirmé), « due » (paiement confirmé par l'admin, commission
//   non encore versée), « payée » (versée). Marquer payée avant la
//   confirmation du paiement est refusé côté serveur.
// - Désactivation par l'admin : connexion, session en cours et
//   rattachement (lien + code) coupés immédiatement.

import { sql } from 'drizzle-orm';

// Alphabet sans caractères confusables au téléphone (pas de 0/O, 1/I/L).
const ALPHABET_CODE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const LONGUEUR_CODE_COURT = 6;

// Génère un code court aléatoire (ex. « K7M2PX »).
export function genererCodeCourt(random = Math.random) {
  let code = '';
  for (let i = 0; i < LONGUEUR_CODE_COURT; i += 1) {
    code += ALPHABET_CODE[Math.floor(random() * ALPHABET_CODE.length)];
  }
  return code;
}

// Code de repli déterministe pour les commerciaux créés avant
// l'existence du code court (ex. « LITE7 ») : unique par identifiant.
export function codeCourtDeRepli(commercialId) {
  return `LITE${Number(commercialId)}`;
}

// Normalise un code saisi par le client : majuscules, sans espaces
// ni tirets. Retourne '' si rien d'utilisable n'a été saisi.
export function normaliserCodeCourt(valeur) {
  if (typeof valeur !== 'string') return '';
  return valeur.toUpperCase().replace(/[\s-]+/g, '').trim();
}

export function codeCourtValide(code) {
  return /^[A-Z0-9]{4,20}$/.test(code);
}

// État d'une commission à partir d'une ligne de vente.
// - 'annulée' : vente annulée, aucune commission.
// - 'payée'   : commission versée au commercial.
// - 'due'     : paiement du client confirmé, commission à verser.
// - 'à venir' : abonnement créé mais paiement non confirmé.
export function etatCommission(vente) {
  if (!vente || vente.statut === 'annulée') return 'annulée';
  if (vente.commissionPayeeAt) return 'payée';
  if (vente.paiementConfirmeAt) return 'due';
  return 'à venir';
}

// Montant de commission d'une vente : 10 % figés du montant de la
// vente confirmée, 0 si la vente est annulée.
export function montantCommission(vente) {
  if (!vente || vente.statut === 'annulée') return 0;
  const montant = Number(vente.montantVente);
  if (!Number.isFinite(montant) || montant <= 0) return 0;
  return Math.round(montant * 0.10 * 100) / 100;
}

// Totaux séparés par état : une commission « à venir » n'est jamais
// comptée comme acquise. `acquises` = dues + payées.
export function totauxCommissions(ventes) {
  const totaux = { aVenir: 0, dues: 0, payees: 0, acquises: 0, caEnregistre: 0, caEncaisse: 0 };
  for (const vente of ventes || []) {
    if (!vente || vente.statut === 'annulée') continue;
    const commission = montantCommission(vente);
    const montant = Number(vente.montantVente) || 0;
    totaux.caEnregistre += montant;
    const etat = etatCommission(vente);
    if (etat === 'à venir') totaux.aVenir += commission;
    if (etat === 'due') totaux.dues += commission;
    if (etat === 'payée') totaux.payees += commission;
    if (etat === 'due' || etat === 'payée') totaux.caEncaisse += montant;
  }
  totaux.acquises = totaux.dues + totaux.payees;
  for (const cle of Object.keys(totaux)) {
    totaux[cle] = Math.round(totaux[cle] * 100) / 100;
  }
  return totaux;
}

// ------------------------------------------------------------
// Schéma additif (même patron que lite_idempotency) : colonnes
// ajoutées sans migration manuelle, idempotent, une fois par
// processus. Les lignes existantes restent « à venir » tant que
// l'admin n'a pas confirmé un paiement réel.
// ------------------------------------------------------------
let schemaReady;

export async function ensureCommercialSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.execute(sql`
        ALTER TABLE saas_commerciaux ADD COLUMN IF NOT EXISTS code_court VARCHAR(20);
        ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS paiement_confirme_at TIMESTAMPTZ;
        ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS commission_payee_at TIMESTAMPTZ;
        CREATE UNIQUE INDEX IF NOT EXISTS saas_commerciaux_code_court_unique
          ON saas_commerciaux (code_court) WHERE code_court IS NOT NULL;
        UPDATE saas_commerciaux SET code_court = 'LITE' || id WHERE code_court IS NULL;
      `);
    })();
  }
  try {
    await schemaReady;
  } catch (error) {
    schemaReady = undefined;
    throw error;
  }
}

// Variante tolérante pour les routes : si le DDL échoue, la requête
// métier qui suit échouera avec son propre message ; on ne masque
// pas l'erreur d'origine dans les journaux.
export async function ensureCommercialSchemaSafe(db) {
  try {
    await ensureCommercialSchema(db);
  } catch (error) {
    console.error('Schéma commercial non prêt :', error?.message || error);
  }
}
