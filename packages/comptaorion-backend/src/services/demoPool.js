// Pool de démonstrations instantanées — ComptaOrioLite (3 déc. 2026).
//
// Problème : la génération d'une démo à la demande (seed complet de
// l'exercice 2025 + clôture, ~1 800 requêtes) prend plusieurs dizaines
// de secondes ; le visiteur attend devant une page blanche. Solution
// (décision de Cap, 19 nov. 2026 — démo instantanée validée) :
// des entreprises démo sont pré-créées à l'avance (remplissage par
// cron, voir src/scripts/refill-demo-pool.js) et stockées dans la
// table `demo_pool`. POST /api/auth/demo attribue alors une démo du
// stock en ~2 s (une transaction : marquer la ligne `attribuee` +
// créer la session) ; si le stock est vide, la génération à la
// demande reste le repli (createDemoEnterprise).
//
// Sécurité / cycle de vie (inchangés) :
// - le plafond anti-abus (5 créations / IP / jour) s'applique aussi
//   aux attributions du pool (checkDemoRateLimit + recordDemoCreation
//   dans la route, comme pour la génération à la demande) ;
// - une démo attribuée reste une démo jetable ordinaire (purge à
//   7 jours, jamais convertie en client, exclue des stats SaaS) ;
// - une démo DISPONIBLE n'est jamais purgée : findPurgeCandidates
//   exclut les entreprises en stock (défense : le stock est du
//   matériel de démonstration, pas une démo utilisée) ;
// - la ligne du pool est supprimée avec l'entreprise
//   (DELETE_BY_ENTREPRISE_ID, trialLifecycle.js).

import crypto from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db.js';
import { demoPool, entreprises, sessions, auditConnexions, users } from '../schema.js';
import { generateToken, generateRefreshToken } from '../auth.js';
import { createDemoEnterprise } from './demoSeed.js';

export const DEMO_POOL_STATUT_DISPONIBLE = 'disponible';
export const DEMO_POOL_STATUT_ATTRIBUEE = 'attribuee';

// Plus ancienne démo disponible du stock (ordre de création).
export async function findAvailablePoolDemo(executor = db) {
  const [row] = await executor.select().from(demoPool).where(
    eq(demoPool.statut, DEMO_POOL_STATUT_DISPONIBLE),
  ).orderBy(asc(demoPool.createdAt), asc(demoPool.id)).limit(1);
  return row || null;
}

// Nombre de démos disponibles en stock.
export async function countAvailablePoolDemos(executor = db) {
  const rows = await executor.select({ id: demoPool.id }).from(demoPool).where(
    eq(demoPool.statut, DEMO_POOL_STATUT_DISPONIBLE),
  );
  return rows.length;
}

// Attribue une démo du stock à un visiteur : marque la ligne
// `attribuee` (horodatée + IP) et crée une session neuve pour
// l'utilisateur démo de l'entreprise, comme après un login.
// Retourne null si le stock est vide (la route bascule alors sur la
// génération à la demande). Tout se fait dans UNE transaction : une
// démo n'est jamais attribuée deux fois.
export async function assignPooledDemo({ ipAddress, userAgent, executor = db } = {}) {
  return executor.transaction(async (tx) => {
    const [poolRow] = await tx.select().from(demoPool).where(
      eq(demoPool.statut, DEMO_POOL_STATUT_DISPONIBLE),
    ).orderBy(asc(demoPool.createdAt), asc(demoPool.id)).limit(1)
      .for('update');
    if (!poolRow) return null;

    const [entreprise] = await tx.select().from(entreprises).where(
      eq(entreprises.id, poolRow.entrepriseId),
    ).limit(1);
    if (!entreprise || !entreprise.isDemo) return null;
    const [demoUser] = await tx.select().from(users).where(
      eq(users.id, poolRow.userId),
    ).limit(1);
    if (!demoUser) return null;

    const [updated] = await tx.update(demoPool).set({
      statut: DEMO_POOL_STATUT_ATTRIBUEE,
      attributedAt: new Date(),
      attributedIp: ipAddress || null,
      updatedAt: new Date(),
    }).where(and(
      eq(demoPool.id, poolRow.id),
      eq(demoPool.statut, DEMO_POOL_STATUT_DISPONIBLE),
    )).returning();
    if (!updated) return null; // course : une autre requête l'a prise entre-temps

    const token = generateToken(demoUser);
    const refreshToken = generateRefreshToken(demoUser);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await tx.insert(sessions).values({
      userId: demoUser.id,
      enterpriseId: entreprise.id,
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      refreshTokenHash: crypto.createHash('sha256').update(refreshToken).digest('hex'),
      ipAddress: ipAddress || 'inconnue',
      userAgent: userAgent || null,
      expiresAt,
    });
    await tx.insert(auditConnexions).values({
      userId: demoUser.id,
      enterpriseId: entreprise.id,
      type: 'login',
      ipAddress: ipAddress || 'inconnue',
      userAgent: userAgent || null,
      statut: 'success',
    });
    await tx.update(users).set({ lastLogin: new Date() }).where(eq(users.id, demoUser.id));

    return {
      user: {
        id: demoUser.id,
        username: demoUser.username,
        email: demoUser.email,
        nom: demoUser.nom,
        prenom: demoUser.prenom,
        role: demoUser.role,
        entrepriseId: demoUser.entrepriseId,
        trialEndsAt: null,
        isDemo: true,
      },
      entreprise,
      token,
      refreshToken,
      isDemo: true,
      fromPool: true,
    };
  });
}

// Remplit le stock : crée `count` entreprises démo neuves (exercice
// 2025 complet + clôture, via createDemoEnterprise) et les enregistre
// dans le pool. Utilisé par le script de remplissage
// (src/scripts/refill-demo-pool.js, cron nocturne) — jamais dans une
// requête HTTP (trop lent). Ne compte pas dans le plafond anti-abus
// (les démos du stock ne sont pas créées par un visiteur).
// Retourne les lignes de pool créées.
export async function refillDemoPool({ count = 5 } = {}) {
  const created = [];
  for (let i = 0; i < count; i += 1) {
    const demo = await createDemoEnterprise({ countTowardLimit: false });
    const [row] = await db.insert(demoPool).values({
      entrepriseId: demo.entreprise.id,
      userId: demo.user.id,
      statut: DEMO_POOL_STATUT_DISPONIBLE,
    }).returning();
    created.push(row);
  }
  return created;
}
