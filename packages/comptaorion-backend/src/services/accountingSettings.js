import { eq } from 'drizzle-orm';
import { parametresComptables } from '../schema.js';

// ---------------------------------------------------------------------------
// Comptes comptables configurables par entreprise.
//
// Règle Cap (11 déc. 2026) : « c'est l'utilisateur qui définit ses
// codes, le logiciel ne doit pas bloquer les codes, le logiciel doit
// être configurable ». Aucun compte du grand livre utilisé par une
// écriture automatique n'est donc imposé par le code : chaque usage
// (ventes, clients, TVA, banque, charges…) a une clé ci-dessous, un
// défaut SYSCOHADA — le compte historiquement utilisé, pour que les
// entreprises existantes et la démo fixe gardent exactement les mêmes
// écritures — et l'entreprise peut le remplacer par le code de son
// choix dans les Réglages. Aucun code n'est bloqué : lettres, chiffres
// et séparateurs sont acceptés, seule la longueur du champ numéro du
// plan comptable (50 caractères) et les jokers SQL (% et _) sont
// refusés, car la résolution se fait par préfixe.
//
// Stockage : parametres_comptables.comptes_configurables (JSON) ne
// contient que les écarts aux défauts. Les deux réglages de
// comportement de trésorerie vivent dans la même table, avec le
// comportement historique comme défaut.
// ---------------------------------------------------------------------------

export const ACCOUNT_SETTING_DEFINITIONS = [
  // Ventes et clients
  { key: 'ventes', group: 'Ventes et clients', label: 'Ventes (produits)', defaultCode: '701' },
  { key: 'clients', group: 'Ventes et clients', label: 'Clients', defaultCode: '411' },
  { key: 'escomptesAccordes', group: 'Ventes et clients', label: 'Escomptes accordés aux clients', defaultCode: '665' },
  { key: 'chequesAEncaisser', group: 'Ventes et clients', label: 'Chèques à encaisser', defaultCode: '513' },
  // Achats et fournisseurs
  { key: 'achatsServices', group: 'Achats et fournisseurs', label: 'Achats et services extérieurs (factures fournisseurs)', defaultCode: '62' },
  { key: 'achatsMarchandises', group: 'Achats et fournisseurs', label: 'Achats de marchandises', defaultCode: '601' },
  { key: 'fournisseurs', group: 'Achats et fournisseurs', label: 'Fournisseurs', defaultCode: '401' },
  { key: 'fournisseursFacturesNonParvenues', group: 'Achats et fournisseurs', label: 'Fournisseurs — factures non parvenues', defaultCode: '408' },
  { key: 'escomptesObtenus', group: 'Achats et fournisseurs', label: 'Escomptes obtenus des fournisseurs', defaultCode: '765' },
  { key: 'ecartsPrix', group: 'Achats et fournisseurs', label: 'Écarts de prix sur achats', defaultCode: '603' },
  { key: 'stock', group: 'Achats et fournisseurs', label: 'Stock', defaultCode: '311' },
  // TVA et État
  { key: 'tvaCollectee', group: 'TVA et État', label: 'TVA collectée (facturée)', defaultCode: '443' },
  { key: 'tvaDeductible', group: 'TVA et État', label: 'TVA déductible (récupérable)', defaultCode: '445' },
  { key: 'tvaDue', group: 'TVA et État', label: 'TVA due à l’État (paiement)', defaultCode: '4434' },
  { key: 'etatImpots', group: 'TVA et État', label: 'État — impôts et taxes (paiement)', defaultCode: '44' },
  // Trésorerie
  { key: 'banque', group: 'Trésorerie', label: 'Banque (repli sans compte désigné)', defaultCode: '52' },
  { key: 'caisse', group: 'Trésorerie', label: 'Caisse', defaultCode: '57' },
  // Personnel et dépenses
  { key: 'personnel', group: 'Personnel et dépenses', label: 'Personnel — rémunérations dues', defaultCode: '421' },
  { key: 'autresChargesExternes', group: 'Personnel et dépenses', label: 'Autres charges externes (dépense sans catégorie précise)', defaultCode: '62' },
  { key: 'chargeLoyer', group: 'Personnel et dépenses', label: 'Charge — loyers', defaultCode: '613' },
  { key: 'chargeTransport', group: 'Personnel et dépenses', label: 'Charge — transport', defaultCode: '624' },
  { key: 'chargeElectriciteEau', group: 'Personnel et dépenses', label: 'Charge — électricité et eau', defaultCode: '6051' },
  { key: 'chargeFournitures', group: 'Personnel et dépenses', label: 'Charge — fournitures', defaultCode: '6053' },
  { key: 'chargeTelecom', group: 'Personnel et dépenses', label: 'Charge — télécommunications', defaultCode: '625' },
  { key: 'chargeHonoraires', group: 'Personnel et dépenses', label: 'Charge — honoraires', defaultCode: '6226' },
  { key: 'chargePublicite', group: 'Personnel et dépenses', label: 'Charge — publicité', defaultCode: '623' },
  { key: 'chargeEntretien', group: 'Personnel et dépenses', label: 'Charge — entretien et réparations', defaultCode: '615' },
  { key: 'chargeAssurance', group: 'Personnel et dépenses', label: 'Charge — assurances', defaultCode: '616' },
  { key: 'chargeFraisBancaires', group: 'Personnel et dépenses', label: 'Charge — frais bancaires', defaultCode: '626' },
  { key: 'chargePersonnel', group: 'Personnel et dépenses', label: 'Charge — personnel', defaultCode: '641' },
  { key: 'chargeImpotsTaxes', group: 'Personnel et dépenses', label: 'Charge — impôts et taxes', defaultCode: '631' },
  // Capitaux et résultat
  { key: 'capital', group: 'Capitaux et résultat', label: 'Capital (solde d’ouverture de caisse)', defaultCode: '101' },
  { key: 'resultatBenefice', group: 'Capitaux et résultat', label: 'Résultat de l’exercice (bénéfice)', defaultCode: '120' },
  { key: 'resultatPerte', group: 'Capitaux et résultat', label: 'Résultat de l’exercice (perte)', defaultCode: '129' },
];

export const DEFAULT_ACCOUNT_CODES = Object.fromEntries(
  ACCOUNT_SETTING_DEFINITIONS.map((definition) => [definition.key, definition.defaultCode]),
);

const KNOWN_KEYS = new Set(Object.keys(DEFAULT_ACCOUNT_CODES));

// Un code défini par l'utilisateur n'est jamais bloqué pour sa forme :
// on refuse seulement ce qui ne peut pas être un numéro de compte du
// plan (vide, plus de 50 caractères, caractères de contrôle, jokers
// SQL % et _ qui fausseraient la résolution par préfixe).
export function normalizeAccountCode(value) {
  if (value === null || value === undefined) return null;
  const code = String(value).trim();
  if (!code || code.length > 50) return null;
  if (/[%_\u0000-\u001f\u007f]/.test(code)) return null;
  return code;
}

export function mergeAccountCodes(stored) {
  const comptes = { ...DEFAULT_ACCOUNT_CODES };
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [key, value] of Object.entries(stored)) {
      if (!KNOWN_KEYS.has(key)) continue;
      const code = normalizeAccountCode(value);
      if (code) comptes[key] = code;
    }
  }
  return comptes;
}

export function normalizeAccountingSettings(row) {
  return {
    comptes: mergeAccountCodes(row?.comptesConfigurables),
    exigerCompteBancaire: row?.exigerCompteBancaire === true,
    bloquerDecouvertBancaire: row?.bloquerDecouvertBancaire === true,
  };
}

export const DEFAULT_ACCOUNTING_SETTINGS = normalizeAccountingSettings(null);

// Valide l'entrée des Réglages et ne conserve que les écarts aux
// défauts (un code remis à sa valeur SYSCOHADA disparaît du JSON).
export function validateAccountCodesInput(input) {
  if (input === undefined) return { ok: true, comptes: undefined, errors: [] };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, comptes: null, errors: ['Les comptes configurables doivent être un objet { clé: numéro }.'] };
  }
  const errors = [];
  const comptes = {};
  for (const [key, value] of Object.entries(input)) {
    if (!KNOWN_KEYS.has(key)) {
      errors.push(`Réglage de compte inconnu : ${key}.`);
      continue;
    }
    if (value === null || value === '') continue; // retour au défaut
    const code = normalizeAccountCode(value);
    if (!code) {
      const definition = ACCOUNT_SETTING_DEFINITIONS.find((item) => item.key === key);
      errors.push(`Numéro de compte invalide pour « ${definition?.label || key} » : 50 caractères maximum, sans % ni _.`);
      continue;
    }
    if (code !== DEFAULT_ACCOUNT_CODES[key]) comptes[key] = code;
  }
  return { ok: errors.length === 0, comptes: errors.length === 0 ? comptes : null, errors };
}

export function accountCode(settings, key) {
  return settings?.comptes?.[key] || DEFAULT_ACCOUNT_CODES[key];
}

// Lecture tolérante : base pas encore migrée, table absente ou
// exécuteur factice des tests sans requête relationnelle → défauts
// SYSCOHADA, jamais d'échec d'écriture pour un réglage. Le cache
// explicite du seed de démo (creerCacheComptes) évite de relire les
// réglages à chaque écriture de la même transaction.
export async function loadAccountingSettings(entrepriseId, executor, cache = null) {
  if (cache?.accountingSettings) return cache.accountingSettings;
  let settings = DEFAULT_ACCOUNTING_SETTINGS;
  try {
    const findFirst = executor?.query?.parametresComptables?.findFirst;
    if (typeof findFirst === 'function') {
      const row = await findFirst.call(executor.query.parametresComptables, {
        where: eq(parametresComptables.entrepriseId, entrepriseId),
      });
      settings = normalizeAccountingSettings(row);
    }
  } catch {
    settings = DEFAULT_ACCOUNTING_SETTINGS;
  }
  if (cache) cache.accountingSettings = settings;
  return settings;
}

// Classification résultat des comptes configurés : un compte de ventes
// ou de charge défini par l'utilisateur hors classes 6/7 SYSCOHADA
// reste un produit / une charge dans le résultat, le bilan et la
// clôture — aucun code n'est bloqué ni ignoré. Correspondance par
// préfixe le plus long (les sous-comptes suivent leur compte configuré).
const PRODUCT_ACCOUNT_KEYS = ['ventes', 'escomptesObtenus'];
const CHARGE_ACCOUNT_KEYS = [
  'achatsServices', 'achatsMarchandises', 'ecartsPrix', 'escomptesAccordes',
  'autresChargesExternes', 'chargeLoyer', 'chargeTransport',
  'chargeElectriciteEau', 'chargeFournitures', 'chargeTelecom',
  'chargeHonoraires', 'chargePublicite', 'chargeEntretien',
  'chargeAssurance', 'chargeFraisBancaires', 'chargePersonnel',
  'chargeImpotsTaxes',
];

export function classifyConfiguredAccount(settings, numero) {
  const code = String(numero || '');
  if (!code) return null;
  let best = null;
  for (const [type, keys] of [['produit', PRODUCT_ACCOUNT_KEYS], ['charge', CHARGE_ACCOUNT_KEYS]]) {
    for (const key of keys) {
      const configured = accountCode(settings, key);
      if (code === configured || code.startsWith(configured)) {
        if (!best || configured.length > best.length) best = { type, length: configured.length };
      }
    }
  }
  return best?.type || null;
}

// Type de résultat effectif d'un compte : classe SYSCOHADA 6/7, ou
// compte configuré de charge/produit hors de ces classes.
export function accountResultType(settings, numero) {
  const code = String(numero || '');
  if (code.startsWith('6')) return 'charge';
  if (code.startsWith('7')) return 'produit';
  return classifyConfiguredAccount(settings, code);
}
