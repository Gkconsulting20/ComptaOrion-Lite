import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { runWithDatabaseContext } from '../src/db.js';
import {
  codeCourtDeRepli,
  codeCourtValide,
  etatCommission,
  genererCodeCourt,
  montantCommission,
  normaliserCodeCourt,
  totauxCommissions,
} from '../src/services/commercial.js';

process.env.JWT_SECRET ||= 'unit-test-commercial-portal-secret';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-commercial-portal-refresh';
process.env.SAAS_PLATFORM_OWNER_EMAIL = 'admin@orionexa.net';

const [{ authMiddleware }, { default: saasPlatformAdminRoutes, requirePlatformOwner }, { default: authRoutes }, { default: commercialPortalRoutes }] = await Promise.all([
  import('../src/auth.js'),
  import('../src/routes/saas-platform-admin.js'),
  import('../src/routes/auth.js'),
  import('../src/routes/commercial-portal.js'),
]);

async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function ownerToken() {
  return jwt.sign({ id: 9, email: 'admin@orionexa.net', role: 'admin', entrepriseId: 2 }, process.env.JWT_SECRET);
}

// --- Règles pures -------------------------------------------------

test('code court : 6 caractères dicibles, sans caractères confusables', () => {
  for (let i = 0; i < 200; i += 1) {
    const code = genererCodeCourt();
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(codeCourtValide(code), true);
  }
  assert.equal(codeCourtDeRepli(7), 'LITE7');
  assert.equal(normaliserCodeCourt(' k7m-2px '), 'K7M2PX');
  assert.equal(normaliserCodeCourt(''), '');
  assert.equal(normaliserCodeCourt(null), '');
  assert.equal(codeCourtValide('AB'), false);
  assert.equal(codeCourtValide('K7M2PX!'), false);
});

test('état de commission : à venir, due au paiement réel, puis payée', () => {
  const base = { statut: 'confirmée', montantVente: '25000', paiementConfirmeAt: null, commissionPayeeAt: null };
  assert.equal(etatCommission(base), 'à venir');
  assert.equal(etatCommission({ ...base, paiementConfirmeAt: new Date() }), 'due');
  assert.equal(etatCommission({ ...base, paiementConfirmeAt: new Date(), commissionPayeeAt: new Date() }), 'payée');
  assert.equal(etatCommission({ ...base, statut: 'annulée' }), 'annulée');
  assert.equal(montantCommission(base), 2500);
  assert.equal(montantCommission({ ...base, statut: 'annulée' }), 0);
});

test('totaux : une commission à venir n’est jamais comptée comme acquise', () => {
  const totaux = totauxCommissions([
    { statut: 'confirmée', montantVente: 25000, paiementConfirmeAt: null, commissionPayeeAt: null },
    { statut: 'confirmée', montantVente: 10000, paiementConfirmeAt: new Date(), commissionPayeeAt: null },
    { statut: 'confirmée', montantVente: 10000, paiementConfirmeAt: new Date(), commissionPayeeAt: new Date() },
    { statut: 'annulée', montantVente: 99999, paiementConfirmeAt: new Date(), commissionPayeeAt: null },
  ]);
  assert.equal(totaux.aVenir, 2500);
  assert.equal(totaux.dues, 1000);
  assert.equal(totaux.payees, 1000);
  assert.equal(totaux.acquises, 2000);
  assert.equal(totaux.caEnregistre, 45000);
  assert.equal(totaux.caEncaisse, 20000);
});

// --- Admin : paiement confirmé / commission payée -----------------

function adminAppWithVente(vente) {
  const app = express();
  const state = { updates: null };
  let selectCount = 0;
  const fakeDb = {
    execute: () => Promise.resolve({ rows: [] }),
    select() {
      selectCount += 1;
      const isOwnerCheck = selectCount === 1;
      const query = {
        from() { return query; },
        where() { return query; },
        limit() {
          return Promise.resolve(isOwnerCheck
            ? [{ email: 'admin@orionexa.net', role: 'admin', actif: true }]
            : (vente ? [vente] : []));
        },
      };
      return query;
    },
    update() {
      const query = {
        set(updates) { state.updates = updates; return query; },
        where() { return query; },
        returning() { return Promise.resolve([{ ...vente, ...state.updates }]); },
      };
      return query;
    },
  };
  app.use(express.json());
  app.use((req, res, next) => runWithDatabaseContext({ db: fakeDb, pool: {} }, next));
  app.use(authMiddleware);
  app.use('/api/saas-admin', requirePlatformOwner, saasPlatformAdminRoutes);
  return { app, state };
}

test('marquer une commission payée avant le paiement réel est refusé (409)', async () => {
  const vente = { id: 5, statut: 'confirmée', montantVente: '25000', paiementConfirmeAt: null, commissionPayeeAt: null };
  const { app, state } = adminAppWithVente(vente);
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/saas-admin/ventes/5/commission-payee`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken()}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, 'COMMISSION_NON_ACQUISE');
    assert.equal(body.etatCommission, 'à venir');
    assert.equal(state.updates, null);
  });
});

test('confirmer le paiement rend la commission due, puis elle peut être payée', async () => {
  const vente = { id: 5, statut: 'confirmée', montantVente: '25000', paiementConfirmeAt: null, commissionPayeeAt: null };
  const { app, state } = adminAppWithVente(vente);
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/saas-admin/ventes/5/paiement-confirme`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken()}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.etatCommission, 'due');
    assert.equal(body.commission, 2500);
    assert.ok(state.updates.paiementConfirmeAt instanceof Date);
  });

  const due = { ...vente, paiementConfirmeAt: new Date() };
  const second = adminAppWithVente(due);
  await withServer(second.app, async (base) => {
    const response = await fetch(`${base}/api/saas-admin/ventes/5/commission-payee`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken()}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).etatCommission, 'payée');
    assert.ok(second.state.updates.commissionPayeeAt instanceof Date);
  });
});

test('désactivation immédiate d’un commercial par l’admin', async () => {
  const commercial = { id: 14, nom: 'Diallo', prenom: 'Awa', email: 'awa@example.test', codeCourt: 'K7M2PX', actif: true };
  const { app, state } = adminAppWithVente(commercial);
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/saas-admin/commerciaux/14/desactiver`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken()}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal(state.updates.actif, false);
  });
});

// --- Portail commercial : cloisonnement et désactivation ----------

function portalApp({ account, clients = [], ventes = [] }) {
  const app = express();
  const fakeDb = {
    execute: () => Promise.resolve({ rows: [{ clients: clients.length }] }),
    select(fields) {
      let tableName;
      const result = () => {
        if (tableName === 'saas_commerciaux') return account ? [account] : [];
        if (tableName === 'saas_clients') return clients;
        if (tableName === 'saas_ventes') return ventes;
        return [];
      };
      const query = {
        from(table) { tableName = table[Symbol.for('drizzle:Name')]; return query; },
        leftJoin() { return query; },
        where() { return query; },
        orderBy() { return Promise.resolve(result()); },
        limit() { return Promise.resolve(result()); },
        then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
      };
      return query;
    },
  };
  app.use(express.json());
  app.use((req, res, next) => runWithDatabaseContext({ db: fakeDb, pool: {} }, next));
  app.use('/api/commercial-portal', commercialPortalRoutes);
  return app;
}

function commercialToken(id, email) {
  return jwt.sign({ id, email, nom: 'Diallo', prenom: 'Awa', type: 'commercial' }, process.env.JWT_SECRET);
}

test('portail : commissions séparées et code court dans le tableau de bord', async () => {
  const account = { id: 14, email: 'awa@example.test', actif: true, codeCourt: 'K7M2PX' };
  const ventes = [
    { id: 1, clientNom: 'Client A', montantVente: '25000', statut: 'confirmée', dateVente: new Date(), paiementConfirmeAt: null, commissionPayeeAt: null },
    { id: 2, clientNom: 'Client B', montantVente: '10000', statut: 'confirmée', dateVente: new Date(), paiementConfirmeAt: new Date(), commissionPayeeAt: null },
  ];
  const app = portalApp({ account, clients: [{ id: 1, entrepriseNom: 'Client A', statut: 'actif', dateInscription: new Date(), source: 'commercial' }], ventes });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/commercial-portal/dashboard`, {
      headers: { Authorization: `Bearer ${commercialToken(14, 'awa@example.test')}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.codeCourt, 'K7M2PX');
    assert.equal(body.lienParrainage, '/?ref=14');
    assert.equal(body.stats.commissions_a_venir, 2500);
    assert.equal(body.stats.commissions_dues, 1000);
    assert.equal(body.stats.commissions_payees, 0);
    assert.equal(body.stats.commissions_totales, 1000);
    assert.equal(body.ventes[0].etatCommission, 'à venir');
    assert.equal(body.ventes[1].etatCommission, 'due');
  });
});

test('portail : un commercial désactivé est coupé, session comprise', async () => {
  const account = { id: 14, email: 'awa@example.test', actif: false, codeCourt: 'K7M2PX' };
  const app = portalApp({ account });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/commercial-portal/dashboard`, {
      headers: { Authorization: `Bearer ${commercialToken(14, 'awa@example.test')}` },
    });
    assert.equal(response.status, 401);
  });
});

test('portail : connexion refusée si le compte est désactivé', async () => {
  const passwordHash = await bcrypt.hash('mot-de-passe-test', 4);
  const account = { id: 14, nom: 'Diallo', prenom: 'Awa', email: 'awa@example.test', actif: false, passwordHash, codeCourt: 'K7M2PX' };
  const app = portalApp({ account });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/commercial-portal/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'awa@example.test', password: 'mot-de-passe-test' }),
    });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /désactivé/);
  });
});

test('portail : un jeton client ne donne pas accès à l’espace commercial', async () => {
  const account = { id: 14, email: 'awa@example.test', actif: true, codeCourt: 'K7M2PX' };
  const app = portalApp({ account });
  const clientToken = jwt.sign({ id: 14, email: 'awa@example.test', role: 'admin', entrepriseId: 3 }, process.env.JWT_SECRET);
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/commercial-portal/dashboard`, {
      headers: { Authorization: `Bearer ${clientToken}` },
    });
    assert.equal(response.status, 403);
  });
});

// --- Inscription d’essai par code court ---------------------------

function registrationApp({ commercialParCode }) {
  const inserted = [];
  let nextId = 100;
  const fakeDb = {
    execute: () => Promise.resolve({ rows: [] }),
    select() {
      let tableName;
      const result = () => {
        if (tableName === 'saas_commerciaux') return commercialParCode ? [commercialParCode] : [];
        if (tableName === 'comptes_comptables') return Array.from({ length: 11 }, (_, index) => ({ id: index + 1 }));
        return [];
      };
      const query = {
        from(table) { tableName = table[Symbol.for('drizzle:Name')]; return query; },
        where() { return query; },
        limit() { return Promise.resolve(result()); },
        then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
      };
      return query;
    },
    insert(table) {
      const tableName = table[Symbol.for('drizzle:Name')];
      let values;
      let saved = false;
      const save = () => {
        if (!saved) { inserted.push({ tableName, values }); saved = true; }
      };
      const query = {
        values(nextValues) { values = nextValues; return query; },
        returning() { save(); return Promise.resolve([{ ...values, id: nextId++ }]); },
        onConflictDoNothing() { return query; },
        then(resolve, reject) { save(); return Promise.resolve().then(resolve, reject); },
      };
      return query;
    },
    transaction(callback) { return callback(fakeDb); },
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => runWithDatabaseContext({ db: fakeDb, pool: {} }, next));
  app.use('/api/auth', authRoutes);
  return { app, inserted };
}

const inscription = {
  username: 'awa-services',
  email: 'awa-services@example.test',
  password: 'mot-de-passe-tres-long',
  nom: 'Diallo',
  prenom: 'Awa',
  entrepriseNom: 'Awa Services',
};

test('inscription avec un code commercial invalide : erreur claire, aucun compte', async () => {
  const { app, inserted } = registrationApp({ commercialParCode: null });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...inscription, codeCommercial: 'ZZZZZZ' }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Code commercial invalide/);
    assert.equal(inserted.length, 0);
  });
});

test('inscription avec le code d’un commercial désactivé : refusée', async () => {
  const { app, inserted } = registrationApp({ commercialParCode: { id: 14, actif: false } });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...inscription, codeCommercial: 'K7M2PX' }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /plus disponible/);
    assert.equal(inserted.length, 0);
  });
});

test('inscription avec un code valide : rattachement automatique au commercial', async () => {
  const { app, inserted } = registrationApp({ commercialParCode: { id: 14, actif: true } });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...inscription, codeCommercial: 'k7m-2px' }),
    });
    assert.equal(response.status, 201);
    const clientSaas = inserted.find((row) => row.tableName === 'saas_clients');
    assert.ok(clientSaas);
    assert.equal(clientSaas.values.commercialId, 14);
    assert.equal(clientSaas.values.source, 'commercial');
    assert.match(clientSaas.values.notes, /code court/);
  });
});
