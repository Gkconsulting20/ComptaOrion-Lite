// Démo fixe — ComptaOrioLite (décision Cap, 4 déc. 2026).
//
// UNE seule entreprise démo permanente, servie à chaque clic sur
// « Essayer la démo » (POST /api/auth/demo) et remise exactement
// comme au départ chaque nuit (reset). Fini le pool de 5 démos
// tournantes (3 déc. 2026) : le visiteur retrouve toujours la même
// entreprise, les mêmes données, la même session.
//
// Désignation : paramètre plateforme `demo_fixe_entreprise_id`
// (table parametres_plateforme, lu par getPlatformParams). L'entreprise
// désignée n'est JAMAIS purgée (classifyPurgeCandidate, motif
// 'demo_fixe' + exclusion SQL dans findPurgeCandidates).
// Entreprise choisie : 35 (vérifiée en base le 4 déc. 2026 — 36
// ventes TTC 4 413 200, 44 achats TTC 2 429 620, 201 écritures,
// clôture CLO-2025-001, jamais modifiée par un visiteur).
//
// Reset (resetFixedDemoEnterprise) : wipe du contenu sur place
// (wipeEnterpriseContent — fiche entreprise, 2 utilisateurs et ligne
// SaaS conservés), restauration de l'identité (fiche, utilisateurs,
// SaaS), réinitialisation du plan SYSCOHADA, puis re-seed complet
// (exercice 2025 + clôture + opérations du jour, seedDemoEnterprise).
// Même id d'entreprise, même utilisateur démo, mêmes données.

import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../db.js';
import { entreprises, users, saasClients, sessions, auditConnexions } from '../schema.js';
import { generateToken, generateRefreshToken, hashPassword } from '../auth.js';
import { getPlatformParams, wipeEnterpriseContent, PLATFORM_OWNER_ENTREPRISE_ID } from './trialLifecycle.js';
import { seedDemoEnterprise, DEMO_EMAIL_DOMAIN } from './demoSeed.js';
import { initializeSyscohadaForEnterprise } from './syscohadaService.js';

export const DEMO_FIXE_PARAM = 'demo_fixe_entreprise_id';

// Valeurs canoniques de la fiche entreprise et des utilisateurs de la
// démo (celles de createDemoEnterprise) : le reset les restaure si un
// visiteur les a modifiées dans Réglages.
const ENTREPRISE_CANONIQUE = {
  nom: 'Entreprise de démonstration (services)',
  adresse: 'Lomé, Togo (démo)',
  ville: 'Lomé',
  pays: 'Togo',
  telephone: '+228 90 00 00 00',
  tauxTva: '18.00',
  systemeComptable: 'SYSCOHADA',
  debutAnneeFiscale: '2025-01-01',
  finAnneeFiscale: '2025-12-31',
  devise: 'XOF',
  symboleDevise: 'XOF',
  actif: true,
  isDemo: true,
};

export function kofiEmailFor(entrepriseId) {
  return `demo-${entrepriseId}-kofi@${DEMO_EMAIL_DOMAIN}`;
}

// Id de la démo fixe désignée (paramètre plateforme), ou null.
export async function getFixedDemoEntrepriseId(executor = db) {
  const params = await getPlatformParams(executor);
  return params.demo_fixe_entreprise_id || null;
}

// Charge l'entreprise fixe + ses 2 utilisateurs (démo + Kofi).
// Retourne null si aucune démo n'est désignée ou si l'entreprise /
// l'utilisateur démo manque.
export async function loadFixedDemo(executor = db) {
  const entrepriseId = await getFixedDemoEntrepriseId(executor);
  if (!entrepriseId) return null;
  const [entreprise] = await executor.select().from(entreprises)
    .where(eq(entreprises.id, entrepriseId)).limit(1);
  if (!entreprise || !entreprise.isDemo) return null;
  const [[demoUser], [kofiUser]] = await Promise.all([
    executor.select().from(users)
      .where(and(eq(users.entrepriseId, entrepriseId), eq(users.email, entreprise.email))).limit(1),
    executor.select().from(users)
      .where(and(eq(users.entrepriseId, entrepriseId), eq(users.email, kofiEmailFor(entrepriseId)))).limit(1),
  ]);
  if (!demoUser) return null;
  return { entreprise, demoUser, kofiUser: kofiUser || null };
}

// Sert la démo fixe : crée une session neuve pour l'utilisateur démo
// de l'entreprise désignée (comme après un login) et la renvoie.
// Retourne null si aucune démo fixe n'est désignée (la route bascule
// alors sur la génération à la demande). Une seule transaction : la
// session n'est créée que si l'entreprise et l'utilisateur existent.
export async function serveFixedDemo({ ipAddress, userAgent, executor = db } = {}) {
  const fixed = await loadFixedDemo(executor);
  if (!fixed) return null;
  const { entreprise, demoUser } = fixed;
  const token = generateToken(demoUser);
  const refreshToken = generateRefreshToken(demoUser);
  await executor.transaction(async (tx) => {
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
  });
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
    entreprise: { ...entreprise, devise: 'XOF', symboleDevise: 'XOF' },
    token,
    refreshToken,
    isDemo: true,
    fromPool: false,
  };
}

// Restaure l'identité de la démo (fiche entreprise, 2 utilisateurs,
// ligne SaaS) aux valeurs canoniques du seed. Appelé par le reset
// après le wipe.
async function restoreFixedDemoIdentity(tx, entrepriseId, entrepriseEmail) {
  await tx.update(entreprises).set({
    ...ENTREPRISE_CANONIQUE,
    email: entrepriseEmail,
  }).where(eq(entreprises.id, entrepriseId));
  await tx.update(users).set({
    nom: 'Démonstration', prenom: '', role: 'admin', actif: true,
  }).where(and(eq(users.entrepriseId, entrepriseId), eq(users.email, entrepriseEmail)));
  const kofiEmail = kofiEmailFor(entrepriseId);
  const [kofiUser] = await tx.select().from(users)
    .where(and(eq(users.entrepriseId, entrepriseId), eq(users.email, kofiEmail))).limit(1);
  if (kofiUser) {
    await tx.update(users).set({
      nom: 'Mensah', prenom: 'Kofi', role: 'employee', actif: true,
    }).where(eq(users.id, kofiUser.id));
  } else {
    await tx.insert(users).values({
      entrepriseId, username: `demo_${entrepriseId}_kofi`, email: kofiEmail,
      passwordHash: await hashPassword(crypto.randomBytes(32).toString('hex')),
      nom: 'Mensah', prenom: 'Kofi', role: 'employee', actif: true,
    });
  }
  const [saasRow] = await tx.select().from(saasClients)
    .where(eq(saasClients.entrepriseId, entrepriseId)).limit(1);
  if (saasRow) {
    await tx.update(saasClients).set({ statut: 'actif', source: 'demo' })
      .where(eq(saasClients.id, saasRow.id));
  } else {
    await tx.insert(saasClients).values({
      entrepriseId, statut: 'actif', source: 'demo',
      notes: 'Démonstration publique — entreprise démo fixe, reset nocturne.',
    });
  }
}

// Remet la démo fixe exactement comme au départ : wipe du contenu sur
// place (même id d'entreprise, même utilisateur démo), restauration
// de l'identité, plan SYSCOHADA, puis re-seed complet (exercice 2025
// + clôture + opérations du jour, datées de `now`).
// Gardes : l'entreprise doit exister, être une démo, et ne jamais
// être l'entreprise 1. L'appelant (route, script de reset) résout
// l'id depuis le paramètre demo_fixe_entreprise_id.
// Retourne { entreprise, user, token, refreshToken, isDemo, summary }.
export async function resetFixedDemoEnterprise({ entrepriseId, now = new Date(), executor = db } = {}) {
  const id = Number(entrepriseId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Identifiant entreprise invalide.');
  if (id === PLATFORM_OWNER_ENTREPRISE_ID) throw new Error('L’entreprise de la plateforme (id 1) ne peut jamais être réinitialisée.');
  const [entreprise] = await executor.select().from(entreprises)
    .where(eq(entreprises.id, id)).limit(1);
  if (!entreprise) throw new Error('Entreprise démo introuvable.');
  if (!entreprise.isDemo) throw new Error('La réinitialisation ne concerne que les entreprises de démonstration.');
  const [demoUser] = await executor.select().from(users)
    .where(and(eq(users.entrepriseId, id), eq(users.email, entreprise.email))).limit(1);
  if (!demoUser) throw new Error('Utilisateur démo introuvable.');

  // 1) Wipe + restauration de l'identité (une transaction).
  await executor.transaction(async (tx) => {
    await wipeEnterpriseContent(tx, id, [entreprise.email, kofiEmailFor(id)]);
    await restoreFixedDemoIdentity(tx, id, entreprise.email);
  });
  // 2) Plan comptable (réinsère ce que le wipe a supprimé).
  await initializeSyscohadaForEnterprise(id);
  // 3) Re-seed complet (nouvelle session, comme à la création).
  const token = generateToken(demoUser);
  const refreshToken = generateRefreshToken(demoUser);
  const seedResult = await executor.transaction(async (tx) => {
    return seedDemoEnterprise(id, demoUser.id, tx, {
      token, refreshToken, ipAddress: 'reset', userAgent: 'reset-fixed-demo', now,
    });
  });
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
    fromPool: false,
    summary: seedResult.summary,
  };
}
