// Démo figée en lecture seule — ComptaOrioLite (décision Cap, 11 déc. 2026).
//
// La démo fixe est UNE entreprise partagée par tous les visiteurs :
// « ce n'est pas une entreprise de test mais une entreprise avec des
// données figées ». Un visiteur ne doit donc rien pouvoir modifier
// (créer un client, encaisser, changer les réglages…) : sans cette
// garde, ses modifications restaient visibles par les visiteurs
// suivants jusqu'à la réinitialisation nocturne.
//
// Principe : toute méthode mutante (POST/PUT/PATCH/DELETE) sur une
// entreprise is_demo est refusée en 403 DEMO_READ_ONLY, sauf une
// courte liste de POST qui ne font que LIRE ou analyser (relevé
// fournisseur, aperçu de rapprochement, analyse photo, analyse de
// paiement). Les GET ne sont jamais bloqués ni même vérifiés en base
// (aucun coût sur la navigation).
//
// La réinitialisation nocturne (script reset-fixed-demo.js) n'est pas
// concernée : elle ne passe pas par HTTP. Le reset visiteur
// (POST /api/auth/demo/reset) est refusé dans routes/demo.js.

import { eq } from 'drizzle-orm';
import { db } from '../db.js';
import { entreprises } from '../schema.js';

export const DEMO_READ_ONLY_CODE = 'DEMO_READ_ONLY';
export const DEMO_READ_ONLY_MESSAGE =
  'Démonstration en lecture seule : les données sont figées et ne peuvent pas être modifiées. Créez votre compte pour saisir vos propres données.';

const METHODES_MUTANTES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// POST qui ne modifient rien (lecture, aperçu ou analyse) : autorisés
// en démo pour que toutes les fonctionnalités restent visibles.
// Chemins relatifs au montage /api (req.path dans le middleware).
const POST_LECTURE_SEULE = [
  /^\/fournisseurs\/etat-compte$/, // relevé fournisseur (génération, pas d'écriture)
  /^\/bank-reconciliations\/preview$/, // aperçu de rapprochement
  /^\/ai\/prepare-local-photo$/, // analyse photo (la confirmation /ai/confirm reste bloquée)
  /^\/ai\/payment-analysis\/\d+$/, // analyse de paiement client
];

// Décision pure (testable sans base) : cette requête doit-elle être
// bloquée si l'entreprise est une démo ? Le chemin peut être donné
// avec ou sans le préfixe /api (montage du middleware).
export function isDemoWriteBlocked(method, path) {
  if (!METHODES_MUTANTES.has(String(method || '').toUpperCase())) return false;
  let chemin = String(path || '').split('?')[0];
  if (chemin === '/api') chemin = '/';
  else if (chemin.startsWith('/api/')) chemin = chemin.slice(4);
  if (String(method).toUpperCase() === 'POST'
    && POST_LECTURE_SEULE.some((motif) => motif.test(chemin))) {
    return false;
  }
  return true;
}

async function entrepriseEstDemo(entrepriseId) {
  const [entreprise] = await db.select({ isDemo: entreprises.isDemo })
    .from(entreprises)
    .where(eq(entreprises.id, Number(entrepriseId)))
    .limit(1);
  return entreprise?.isDemo === true;
}

// Fabrique testable : `estDemo` injectable pour les tests unitaires.
export function createDemoReadOnlyMiddleware({ estDemo = entrepriseEstDemo } = {}) {
  return async function demoReadOnlyMiddleware(req, res, next) {
    try {
      if (!isDemoWriteBlocked(req.method, req.originalUrl || req.path)) return next();
      const entrepriseId = req.user?.entrepriseId ?? req.entrepriseId;
      if (!entrepriseId) return next(); // l'auth/isolation a déjà tranché en amont
      if (!(await estDemo(entrepriseId))) return next();
      return res.status(403).json({
        code: DEMO_READ_ONLY_CODE,
        error: DEMO_READ_ONLY_MESSAGE,
      });
    } catch (error) {
      return next(error);
    }
  };
}

export const demoReadOnlyMiddleware = createDemoReadOnlyMiddleware();
