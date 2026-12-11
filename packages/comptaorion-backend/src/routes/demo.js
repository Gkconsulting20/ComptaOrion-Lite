// Mode démo public — ComptaOrioLite (27 nov. 2026, démo fixe 4 déc. 2026).
//
// POST /api/auth/demo — ouvre la DÉMO FIXE (publique). Montée sous
// /api/auth, déjà public : /api/public n'est PAS monté dans Lite
// (routes/public-inscription.js existe mais n'est référencé nulle
// part) et créer ce montage pour la seule démo ajouterait une surface
// publique sans bénéfice. La route renvoie
// { user: { …, trialEndsAt: null, isDemo: true }, entreprise, token,
//   refreshToken, isDemo: true } — le frontend stocke la session
// exactement comme après un login.
//
// Démo fixe (décision Cap, 4 déc. 2026) : UNE seule entreprise démo
// permanente (paramètre plateforme demo_fixe_entreprise_id,
// services/demoFixe.js), servie à chaque clic — plus d'attribution
// tournante, plus de création par clic. Si aucune démo fixe n'est
// désignée (paramètre absent), la route bascule sur la génération à
// la demande (createDemoEnterprise) pour que le bouton ne casse
// jamais. Le plafond anti-abus (5 créations / IP / jour) s'applique
// aux deux chemins ; le reset reste exempté (le visiteur possède
// déjà une démo).
// POST /api/auth/demo/reset — REFUSÉ depuis le 11 déc. 2026 (Cap :
// démo figée en lecture seule). Un visiteur ne réinitialise plus la
// démo partagée ; seule la réinitialisation nocturne (script
// reset-fixed-demo.js, hors HTTP) remet les données figées en place.

import express from 'express';
import { db } from '../db.js';
import { authMiddleware } from '../auth.js';
import { createDemoEnterprise } from '../services/demoSeed.js';
import { serveFixedDemo } from '../services/demoFixe.js';
import { checkDemoRateLimit, recordDemoCreation } from '../services/trialLifecycle.js';

const router = express.Router();

function clientIp(req) {
  return req.headers['cf-connecting-ip']
    || req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.ip
    || 'inconnue';
}

router.post('/demo', async (req, res) => {
  try {
    const ipAddress = clientIp(req);
    const userAgent = req.get('user-agent');
    // Plafond anti-abus d'abord (même pour la démo fixe : chaque clic
    // crée une session).
    await checkDemoRateLimit(ipAddress);
    // Chemin normal : la démo fixe désignée (~2 s, même entreprise).
    const fixed = await serveFixedDemo({ ipAddress, userAgent });
    if (fixed) {
      await recordDemoCreation(ipAddress, db);
      return res.status(201).json(fixed);
    }
    // Repli : aucune démo fixe désignée — génération à la demande
    // (exercice 2025 complet, plus lent). Ne devrait plus arriver une
    // fois le paramètre demo_fixe_entreprise_id posé en base.
    console.warn('Aucune démo fixe désignée (demo_fixe_entreprise_id absent) : génération à la demande.');
    const demo = await createDemoEnterprise({
      ipAddress,
      userAgent,
      countTowardLimit: false, // déjà compté ci-dessus
    });
    return res.status(201).json(demo);
  } catch (error) {
    const status = error?.status || 500;
    if (status >= 500) console.error('Erreur création démo:', error?.message || error);
    return res.status(status).json({
      error: status >= 500
        ? 'Impossible de créer la démonstration. Réessayez.'
        : error.message,
      ...(error?.code ? { code: error.code } : {}),
    });
  }
});

router.post('/demo/reset', authMiddleware, async (req, res) => {
  return res.status(403).json({
    code: 'DEMO_READ_ONLY',
    error: 'La démonstration est figée en lecture seule : elle ne peut pas être réinitialisée par un visiteur. Elle est remise en place automatiquement chaque nuit.',
  });
});

export default router;
