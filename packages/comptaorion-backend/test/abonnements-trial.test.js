import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { runWithDatabaseContext } from '../src/db.js';
import { abonnements, plansAbonnement } from '../src/schema.js';

process.env.JWT_SECRET ||= 'unit-test-access-fixture-not-for-production';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-refresh-fixture-not-for-production';
process.env.SAAS_PLATFORM_OWNER_EMAIL = 'admin@orionexa.net';

const { default: abonnementsRouter } = await import('../src/routes/abonnements.js');
const [{ authMiddleware }, { default: saasPlatformAdminRoutes, requirePlatformOwner }] = await Promise.all([
  import('../src/auth.js'),
  import('../src/routes/saas-platform-admin.js'),
]);

function fakeDb({ selectRows = [] } = {}) {
  const queue = [...selectRows];
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(queue.shift() || []),
    then: (resolve, reject) => Promise.resolve(queue.shift() || []).then(resolve, reject),
  };
  return { select: () => chain };
}

async function withApi(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (method, path, body, extraHeaders = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try { await run(request); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function abonnementsApp(fake) {
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    req.user = { id: 36, entrepriseId: 34 };
    req.userId = 36;
    req.entrepriseId = 34;
    return runWithDatabaseContext({ db: fake, pool: {} }, next);
  });
  app.use('/api/abonnements', abonnementsRouter);
  return app;
}

// Bug F (4 déc. 2026) : une entreprise en essai n'a AUCUNE ligne dans
// `abonnements` (l'essai vit dans `saas_clients`) — GET
// /api/abonnements/:entrepriseId renvoyait 404 et l'onglet Abonnement
// restait vide. La route renvoie désormais un abonnement d'essai
// synthétisé.

test('bug F : une entreprise en essai voit son abonnement d’essai (pas de 404)', async () => {
  // File : aucun abonnement, puis client SaaS en essai (inscrit le
  // 4 déc. 2026, essai jusqu'au 3 janv. 2027).
  const fake = fakeDb({ selectRows: [[], [{ id: 5, entrepriseId: 34, statut: 'trial', dateInscription: '2026-12-04T01:26:17.832Z' }]] });
  await withApi(abonnementsApp(fake), async (request) => {
    const res = await request('GET', '/abonnements/34');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.planNom, 'Essai gratuit');
    assert.equal(body.statut, 'essai');
    assert.equal(body.isTrial, true);
    assert.equal(body.montantMensuel, '0');
    assert.match(body.dateExpiration, /^2027-01-03/);
  });
});

test('bug F : sans abonnement ni client SaaS, le 404 est conservé', async () => {
  const fake = fakeDb({ selectRows: [[], []] });
  await withApi(abonnementsApp(fake), async (request) => {
    const res = await request('GET', '/abonnements/34');
    assert.equal(res.status, 404);
  });
});

test('bug F : un abonnement payant renvoie son nom de forfait joint', async () => {
  const fake = fakeDb({
    selectRows: [
      [{ id: 1, entrepriseId: 34, planId: 2, statut: 'actif', montantMensuel: '2500', dateDebut: '2026-12-01', dateExpiration: '2027-01-01' }],
      [{ nom: 'Services' }],
    ],
  });
  await withApi(abonnementsApp(fake), async (request) => {
    const res = await request('GET', '/abonnements/34');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.planNom, 'Services');
    assert.equal(body.planId, 2);
  });
});

// Bug G (4 déc. 2026) : les forfaits actifs portaient littéralement
// « Services — brouillon » / « Équipe — brouillon » (brouillons créés
// puis activés le 28 nov. sans renommage). POST /plans/proposals
// renomme désormais la ligne assortie vers le nom propre au lieu de
// créer un doublon.

function tokenFor(email = 'admin@orionexa.net') {
  return jwt.sign({ id: 9, email, role: 'admin', entrepriseId: 2 }, process.env.JWT_SECRET);
}

test('bug G : POST /plans/proposals renomme les forfaits « — brouillon » sans créer de doublon', async () => {
  const account = { email: 'admin@orionexa.net', role: 'admin', actif: true };
  const plans = [
    { id: 2, nom: 'Services — brouillon', prix: '2500', actif: true, descriptionFeatures: 'anciennes fonctions Services' },
    { id: 3, nom: 'Équipe — brouillon', prix: '10000', actif: true, descriptionFeatures: 'anciennes fonctions Équipe' },
  ];
  const updates = [];
  const insertions = [];
  const queue = [[account], plans, plans];
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(queue.shift() || []),
    then: (resolve, reject) => Promise.resolve(queue.shift() || []).then(resolve, reject),
  };
  const fake = {
    select: () => chain,
    update: (table) => ({
      set: (values) => {
        updates.push({ table, values });
        return { where: () => ({ returning: async () => [{ id: 1, ...values }] }) };
      },
    }),
    insert: (table) => ({
      values: (rows) => {
        insertions.push({ table, rows });
        return { returning: async () => [{ id: 99, ...rows }] };
      },
    }),
  };

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => runWithDatabaseContext({ db: fake, pool: {} }, next));
  app.use(authMiddleware);
  app.use('/api/saas-admin', requirePlatformOwner, saasPlatformAdminRoutes);

  await withApi(app, async (request) => {
    const res = await request('POST', '/saas-admin/plans/proposals', undefined, { Authorization: `Bearer ${tokenFor()}` });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.created, 0);
    assert.equal(body.updated, 2);
    assert.equal(insertions.length, 0);
    const renames = updates.filter((u) => u.table === plansAbonnement).map((u) => u.values.nom).sort();
    assert.deepEqual(renames, ['Services', 'Équipe']);
  });
});
