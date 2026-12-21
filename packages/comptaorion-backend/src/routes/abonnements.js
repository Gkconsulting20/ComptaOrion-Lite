import { Router } from 'express';
import { db } from '../db.js';
import { abonnements, plansAbonnement, facturesAbonnement, saasClients } from '../schema.js';
import { getTrialEnd } from '../trial-access.js';
import { eq } from 'drizzle-orm';
import { normalizeCurrency, normalizePlanDescription } from '../utils/currency.js';

const router = Router();

// Garde-fou de tenant (restructuration Lite, 3 déc. 2026) : un utilisateur
// ne lit / ne modifie que l'abonnement de sa propre entreprise.
function assertTenant(req, res, entrepriseId) {
  if (!Number.isInteger(entrepriseId) || entrepriseId !== req.entrepriseId) {
    res.status(403).json({ error: 'Accès refusé à cet abonnement' });
    return false;
  }
  return true;
}

async function findAbonnementById(id) {
  const [abonnement] = await db.select().from(abonnements).where(eq(abonnements.id, parseInt(id)));
  return abonnement || null;
}

// GET all subscription plans
router.get('/plans', async (req, res) => {
  try {
    const plans = await db.select().from(plansAbonnement).where(eq(plansAbonnement.actif, true));
    res.json(plans.map((plan) => ({
      ...plan,
      devise: normalizeCurrency(plan.devise),
      descriptionFeatures: normalizePlanDescription(plan.descriptionFeatures),
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET subscription details for company
router.get('/:entrepriseId', async (req, res) => {
  try {
    const { entrepriseId } = req.params;
    if (!assertTenant(req, res, parseInt(entrepriseId))) return;
    const subscription = await db.select().from(abonnements).where(eq(abonnements.entrepriseId, parseInt(entrepriseId)));
    
    if (!subscription.length) {
      // Bug F : une entreprise en essai n'a AUCUNE ligne dans
      // `abonnements` (l'essai vit dans `saas_clients`) — la route
      // renvoyait 404 et l'onglet Abonnement restait vide. On renvoie
      // un abonnement d'essai synthétisé à partir de saas_clients.
      const [client] = await db.select().from(saasClients).where(eq(saasClients.entrepriseId, parseInt(entrepriseId))).limit(1);
      if (client && client.statut === 'trial') {
        const dateExpiration = getTrialEnd(client.dateInscription);
        const expire = dateExpiration ? new Date() >= dateExpiration : false;
        return res.json({
          entrepriseId: parseInt(entrepriseId),
          planId: null,
          planNom: 'Essai gratuit',
          statut: expire ? 'expire' : 'essai',
          dateDebut: client.dateInscription,
          dateExpiration: dateExpiration ? dateExpiration.toISOString() : null,
          montantMensuel: '0',
          isTrial: true,
        });
      }
      return res.status(404).json({ error: 'Subscription not found' });
    }

    // Nom du forfait joint (l'onglet affiche planNom || planId).
    const [plan] = await db.select({ nom: plansAbonnement.nom }).from(plansAbonnement).where(eq(plansAbonnement.id, subscription[0].planId)).limit(1);
    res.json({ ...subscription[0], planNom: plan?.nom || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET billing invoices
router.get('/:entrepriseId/factures', async (req, res) => {
  try {
    const { entrepriseId } = req.params;
    if (!assertTenant(req, res, parseInt(entrepriseId))) return;
    const invoices = await db.select().from(facturesAbonnement).where(eq(facturesAbonnement.entrepriseId, parseInt(entrepriseId)));
    res.json(invoices);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH update subscription
router.patch('/:abonnementId', async (req, res) => {
  try {
    const { abonnementId } = req.params;
    const abonnement = await findAbonnementById(abonnementId);
    if (!abonnement) return res.status(404).json({ error: 'Subscription not found' });
    if (!assertTenant(req, res, abonnement.entrepriseId)) return;
    const updates = req.body;
    
    const result = await db.update(abonnements)
      .set(updates)
      .where(eq(abonnements.id, parseInt(abonnementId)))
      .returning();
    
    res.json(result[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST cancel subscription
router.post('/:abonnementId/annuler', async (req, res) => {
  try {
    const { abonnementId } = req.params;
    const abonnement = await findAbonnementById(abonnementId);
    if (!abonnement) return res.status(404).json({ error: 'Subscription not found' });
    if (!assertTenant(req, res, abonnement.entrepriseId)) return;
    
    const result = await db.update(abonnements)
      .set({ statut: 'annule' })
      .where(eq(abonnements.id, parseInt(abonnementId)))
      .returning();
    
    res.json(result[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
