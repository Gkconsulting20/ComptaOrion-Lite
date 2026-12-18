import express from 'express';
import { db } from '../db.js';
import { saasCommerciaux, saasClients, saasVentes, entreprises } from '../schema.js';
import { eq, desc, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  codeCourtDeRepli,
  ensureCommercialSchemaSafe,
  etatCommission,
  montantCommission,
  totauxCommissions,
} from '../services/commercial.js';

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;

// Colonnes code_court / paiement_confirme_at / commission_payee_at
// créées au premier appel si absentes (voir services/commercial.js).
router.use(async (_req, _res, next) => {
  await ensureCommercialSchemaSafe(db);
  next();
});

async function authenticateCommercial(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token manquant' });
  }

  const token = authHeader.split(' ')[1];
  try {
    if (!JWT_SECRET) return res.status(503).json({ error: 'Authentification commerciale non configurée.' });
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'commercial') {
      return res.status(403).json({ error: 'Accès non autorisé' });
    }
    const [account] = await db.select({
      id: saasCommerciaux.id,
      email: saasCommerciaux.email,
      actif: saasCommerciaux.actif,
    })
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.id, Number(decoded.id)))
      .limit(1);
    // Désactivation immédiate : une session en cours est coupée dès
    // que l'admin désactive le compte.
    if (!account?.actif || account.email !== decoded.email) {
      return res.status(401).json({ error: 'Session commerciale expirée ou désactivée.' });
    }
    req.commercial = decoded;
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Token invalide' });
  }
}

router.post('/login', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis' });
    }

    const [commercial] = await db.select()
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.email, email.toLowerCase()))
      .limit(1);

    if (!commercial) {
      return res.status(401).json({ error: 'Identifiants incorrects' });
    }

    if (!commercial.actif) {
      return res.status(403).json({ error: 'Compte désactivé' });
    }

    if (!commercial.passwordHash) {
      return res.status(400).json({ error: 'Mot de passe non configuré. Contactez l\'administrateur.' });
    }

    const isValidPassword = await bcrypt.compare(password, commercial.passwordHash);
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Identifiants incorrects' });
    }

    if (!JWT_SECRET) return res.status(503).json({ error: 'Authentification commerciale non configurée.' });
    const token = jwt.sign(
      {
        id: commercial.id,
        email: commercial.email,
        nom: commercial.nom,
        prenom: commercial.prenom,
        type: 'commercial'
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      success: true,
      token,
      commercial: {
        id: commercial.id,
        nom: commercial.nom,
        prenom: commercial.prenom,
        email: commercial.email,
        region: commercial.region,
        codeCourt: commercial.codeCourt || codeCourtDeRepli(commercial.id),
        commission: 10
      }
    });
  } catch (error) {
    console.error('Erreur login commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

router.get('/me', authenticateCommercial, async (req, res) => {
  try {
    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      email: saasCommerciaux.email,
      telephone: saasCommerciaux.telephone,
      region: saasCommerciaux.region,
      codeCourt: saasCommerciaux.codeCourt,
      commission: sql`10`,
      objectifMensuel: saasCommerciaux.objectifMensuel
    })
    .from(saasCommerciaux)
    .where(eq(saasCommerciaux.id, req.commercial.id))
    .limit(1);

    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }

    res.json({
      ...commercial,
      codeCourt: commercial.codeCourt || codeCourtDeRepli(commercial.id),
      lienParrainage: `/?ref=${commercial.id}`,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Une ligne de vente présentée au commercial : montant, commission
// de 10 % et son état (à venir / due / payée). Jamais de données
// comptables du client, jamais les ventes d'un autre commercial.
function presenterVente(vente) {
  return {
    id: vente.id,
    clientNom: vente.clientNom,
    montantVente: vente.montantVente,
    commission: montantCommission(vente),
    etatCommission: etatCommission(vente),
    paiementConfirmeAt: vente.paiementConfirmeAt || null,
    commissionPayeeAt: vente.commissionPayeeAt || null,
    dateVente: vente.dateVente,
    statut: vente.statut,
  };
}

const champsVente = {
  id: saasVentes.id,
  clientNom: entreprises.nom,
  montantVente: saasVentes.montantVente,
  paiementConfirmeAt: saasVentes.paiementConfirmeAt,
  commissionPayeeAt: saasVentes.commissionPayeeAt,
  dateVente: saasVentes.dateVente,
  statut: saasVentes.statut,
};

router.get('/dashboard', authenticateCommercial, async (req, res) => {
  try {
    const commercialId = Number(req.commercial.id);

    const [profil] = await db.select({
      codeCourt: saasCommerciaux.codeCourt,
    })
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.id, commercialId))
      .limit(1);

    const clients = await db.select({
      id: saasClients.id,
      entrepriseNom: entreprises.nom,
      statut: saasClients.statut,
      dateInscription: saasClients.dateInscription,
      source: saasClients.source
    })
    .from(saasClients)
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(eq(saasClients.commercialId, commercialId))
    .orderBy(desc(saasClients.dateInscription));

    const ventesBrutes = await db.select(champsVente)
    .from(saasVentes)
    .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(eq(saasVentes.commercialId, commercialId))
    .orderBy(desc(saasVentes.dateVente));

    const ventes = ventesBrutes.map(presenterVente);
    // Comptage corrigé (18 déc. 2026) : une commission n'est acquise
    // qu'au paiement réel du client. « À venir » reste séparée.
    const totaux = totauxCommissions(ventesBrutes);
    const debutMois = new Date();
    debutMois.setDate(1);
    debutMois.setHours(0, 0, 0, 0);
    const totauxMois = totauxCommissions(
      ventesBrutes.filter((vente) => new Date(vente.dateVente) >= debutMois),
    );

    res.json({
      stats: {
        total_clients: clients.length,
        clients_actifs: clients.filter((client) => client.statut === 'actif').length,
        ca_total: totaux.caEnregistre,
        ca_encaisse: totaux.caEncaisse,
        ca_mois: totauxMois.caEnregistre,
        commissions_totales: totaux.acquises,
        commissions_a_venir: totaux.aVenir,
        commissions_dues: totaux.dues,
        commissions_payees: totaux.payees,
        commissions_mois: totauxMois.acquises,
      },
      clients,
      ventes,
      codeCourt: profil?.codeCourt || codeCourtDeRepli(commercialId),
      lienParrainage: `/?ref=${commercialId}`
    });
  } catch (error) {
    console.error('Erreur dashboard commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

function reportPeriod(req, res) {
  const today = new Date();
  const defaultTo = today.toISOString().slice(0, 10);
  const defaultFrom = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);
  const from = String(req.query.from || defaultFrom);
  const to = String(req.query.to || defaultTo);
  const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
    && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
  if (!validDate(from) || !validDate(to) || from > to) {
    res.status(400).json({ error: 'Période invalide. Utilisez des dates AAAA-MM-JJ.' });
    return null;
  }
  return { from, to };
}

router.get('/reports', authenticateCommercial, async (req, res) => {
  const period = reportPeriod(req, res);
  if (!period) return;
  try {
    const commercialId = Number(req.commercial.id);
    const [salesResult, clientCountResult] = await Promise.all([
      db.select(champsVente)
        .from(saasVentes)
        .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
        .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
        .where(sql`${saasVentes.commercialId} = ${commercialId}
          AND ${saasVentes.dateVente} >= ${period.from}::date
          AND ${saasVentes.dateVente} < (${period.to}::date + interval '1 day')`)
        .orderBy(desc(saasVentes.dateVente)),
      db.execute(sql`
        SELECT COUNT(*)::int AS clients
        FROM saas_clients
        WHERE commercial_id = ${commercialId}
          AND date_inscription >= ${period.from}::date
          AND date_inscription < (${period.to}::date + interval '1 day')
      `),
    ]);
    const clientCount = clientCountResult.rows?.[0] || clientCountResult[0] || {};
    const totaux = totauxCommissions(salesResult);
    const stats = {
      clients: Number(clientCount.clients || 0),
      ventes: salesResult.length,
      ca: totaux.caEnregistre,
      caEncaisse: totaux.caEncaisse,
      commissions: totaux.acquises,
      commissionsAVenir: totaux.aVenir,
      commissionsDues: totaux.dues,
      commissionsPayees: totaux.payees,
    };
    res.json({ period, stats, ventes: salesResult.map(presenterVente) });
  } catch (error) {
    req.log?.error({ err: error }, 'Erreur rapport commercial');
    res.status(500).json({ error: 'Impossible de générer le rapport commercial.' });
  }
});

export default router;
