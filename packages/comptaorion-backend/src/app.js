import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import authRoutes from './routes/auth.js';
import demoRoutes from './routes/demo.js';
import authSecurityRoutes from './routes/auth-security.js';
import clientsRoutes from './routes/clients.js';
import produitsRoutes from './routes/produits.js';
import facturesRoutes from './routes/factures.js';
import depensesRoutes from './routes/dépenses.js';
import financialReportsRoutes from './routes/financial-reports.js';
import aiRoutes from './routes/ai.js';
import liteAccountingRoutes from './routes/lite-accounting.js';
import clotureExerciceRoutes from './routes/cloture-exercice.js';
import comptabiliteRoutes from './routes/comptabilite.js';
import impotsRoutes from './routes/impots.js';
import tresorerieRoutes from './routes/tresorerie.js';
import bankReconciliationRoutes from './routes/bank-reconciliation.js';
import fournisseursRoutes from './routes/fournisseurs.js';
import achatsRoutes from './routes/achats.js';
import parametresRoutes from './routes/parametres.js';
import abonnementsRoutes from './routes/abonnements.js';
import importRoutes from './routes/import.js';
import uploadRoutes from './routes/upload.js';
import entrepriseUtilisateursRoutes from './routes/entreprise-utilisateurs.js';
import tableauBordRoutes from './routes/tableau-bord.js';
import saasPlatformAdminRoutes, { requirePlatformOwner } from './routes/saas-platform-admin.js';
import commercialPortalRoutes from './routes/commercial-portal.js';
import { authMiddleware, entrepriseIsolation } from './auth.js';
import { createTenantMiddleware } from './utils/rlsPolicies.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import { demoReadOnlyMiddleware } from './middleware/demoGuard.js';
import { trialAccessMiddleware } from './trial-access.js';

const app = express();
// Larger body only for transient photo inference, not for all API endpoints.
app.use('/api/ai/prepare-photo', express.json({ limit: '6mb' }));
app.use('/api/bank-reconciliations', express.json({ limit: '4mb' }));
app.use(express.json({ limit: '100kb' }));
app.get('/api/health', (_req, res) => res.json({ status: 'ok', application: 'ComptaOrion Lite' }));
app.get('/api/healthz', (_req, res) => res.json({ status: 'ok', application: 'ComptaOrion Lite' }));
app.use('/api/auth', authRoutes);
app.use('/api/auth', demoRoutes); // Mode démo public : POST /api/auth/demo (+ /reset).
// /api/public n'est PAS monté dans Lite (public-inscription.js non
// référencé) : la démo vit sous /api/auth, déjà public.
app.use('/api/auth-security', authSecurityRoutes);
app.use('/api/commercial-portal', commercialPortalRoutes);
app.use('/api/saas-admin', authMiddleware, requirePlatformOwner, saasPlatformAdminRoutes);
// Démo figée (Cap, 11 déc. 2026) : demoReadOnlyMiddleware refuse toute
// écriture sur l'entreprise démo partagée (lecture seule visiteur).
app.use('/api', authMiddleware, entrepriseIsolation, demoReadOnlyMiddleware, trialAccessMiddleware, createTenantMiddleware(), idempotencyMiddleware);
app.use('/api/clients', clientsRoutes);
app.use('/api/produits', produitsRoutes);
app.use('/api/factures', facturesRoutes);
app.use('/api/depenses', depensesRoutes);
app.use('/api/tableau-bord', tableauBordRoutes); // Chargement initial regroupé (28 nov. 2026, perf).
app.use('/api/financial-reports', financialReportsRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api', liteAccountingRoutes);
app.use('/api', clotureExerciceRoutes);
// Comptabilité générale (journaux, grand livre, balance, bilan, compte
// de résultat) et impôts (résumé TVA, déclarations) : routeurs longtemps
// non montés (404 « Route non disponible dans Lite »). Aucun conflit de
// chemin avec les routeurs déjà montés ; la clôture reste dans
// cloture-exercice.js (extraite de comptabilite.js) et /financial-reports
// reste la référence des états financiers.
app.use('/api/comptabilite', comptabiliteRoutes);
app.use('/api/impots', impotsRoutes);
app.use('/api/tresorerie', tresorerieRoutes);
app.use('/api/bank-reconciliations', bankReconciliationRoutes);
// Fournisseurs, achats, paramètres et abonnements (restructuration
// Lite, 3 déc. 2026, Cap) : routeurs longtemps non montés (404 « Route
// non disponible dans Lite »). Montés APRÈS le bloc /api ci-dessus pour
// hériter de l'authentification, de l'isolation par entreprise et du
// contrôle d'essai. Aucun conflit de chemin avec les routeurs existants.
app.use('/api/fournisseurs', fournisseursRoutes);
app.use('/api/achats', achatsRoutes);
app.use('/api/parametres', parametresRoutes);
app.use('/api/abonnements', abonnementsRoutes);
// Imports de données (CSV/Excel/IIF) et logo d'entreprise : routeurs
// longtemps non montés (404 « Route non disponible dans Lite »). Ils
// portent les contrôles de stockage des forfaits (403
// PLAN_LIMIT_REACHED) ; upload.js ne touche plus au disque (data URL
// dans entreprises.logo_url) pour rester compatible avec le Worker.
// Ajout d'utilisateurs à une entreprise existante (propriétaire
// admin, sans e-mail) : POST /api/entreprise/utilisateurs, protégé
// par la limite d'utilisateurs du forfait.
app.use('/api/import', importRoutes);
app.use('/api', uploadRoutes);
app.use('/api/entreprise/utilisateurs', entrepriseUtilisateursRoutes);
app.use((error, _req, res, next) => {
  if (error.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'Photo trop volumineuse (4 Mio maximum).' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Corps JSON invalide.' });
  return next(error);
});
app.use('/api', (_req, res) => res.status(404).json({ error: 'Route non disponible dans Lite' }));
// Cloudflare serves the frontend through its ASSETS binding, not a filesystem.
if (process.env.CLOUDFLARE_WORKER !== 'true') {
  const dist = fileURLToPath(new URL('../../../artifacts/comptaorion-lite/dist/public/', import.meta.url));
  app.use(express.static(dist));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}
export default app;
