import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { runWithDatabaseContext } from '../src/db.js';
import { factures } from '../src/schema.js';
import {
  isValidIsoDate,
  resolveDateRange,
  resolveOperationDate,
  resolveUpdatedDate,
} from '../src/utils/operationDate.js';

process.env.JWT_SECRET ||= 'unit-test-access-fixture-not-for-production';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-refresh-fixture-not-for-production';
const { default: facturesRouter } = await import('../src/routes/factures.js');
const { default: depensesRouter } = await import('../src/routes/dépenses.js');
const { default: achatsRouter } = await import('../src/routes/achats.js');
const { default: comptabiliteRouter } = await import('../src/routes/comptabilite.js');
const { default: bankReconciliationRouter } = await import('../src/routes/bank-reconciliation.js');
const { default: liteAccountingRouter } = await import('../src/routes/lite-accounting.js');
const { default: tresorerieRouter } = await import('../src/routes/tresorerie.js');

// Dates d'opération modifiables (Cap, 27 déc. 2026) : défaut jour de
// saisie, date choisie conservée telle quelle (reprise d'un exercice
// 2026), date impossible refusée en 400 sans rien enregistrer.

test('isValidIsoDate : date réelle du calendrier uniquement', () => {
  assert.equal(isValidIsoDate('2026-01-15'), true);
  assert.equal(isValidIsoDate('2024-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('2026-13-01'), false);
  assert.equal(isValidIsoDate('15/01/2026'), false);
  assert.equal(isValidIsoDate('2026-1-5'), false);
  assert.equal(isValidIsoDate(''), false);
  assert.equal(isValidIsoDate(null), false);
  assert.equal(isValidIsoDate(20260115), false);
});

test('resolveOperationDate : défaut jour, date choisie conservée, invalide refusée', () => {
  const now = new Date('2026-12-27T12:00:00.000Z');
  assert.equal(resolveOperationDate(undefined, 'La date', { now }), '2026-12-27');
  assert.equal(resolveOperationDate('', 'La date', { now }), '2026-12-27');
  assert.equal(resolveOperationDate('2026-03-04', 'La date', { now }), '2026-03-04');
  // Aucune interdiction générale des dates futures dans Lite.
  assert.equal(resolveOperationDate('2027-01-15', 'La date', { now }), '2027-01-15');
  assert.equal(resolveOperationDate(undefined, 'La date', { nullable: true, now }), null);
  assert.throws(
    () => resolveOperationDate('2026-02-31', 'La date de la facture'),
    (error) => error.status === 400 && /date de la facture est invalide/.test(error.message),
  );
});

test('resolveUpdatedDate et resolveDateRange', () => {
  assert.equal(resolveUpdatedDate(undefined, 'La date'), undefined);
  assert.equal(resolveUpdatedDate(null, 'La date', { nullable: true }), null);
  assert.throws(() => resolveUpdatedDate('', 'La date'), (error) => error.status === 400);
  assert.deepEqual(resolveDateRange('2026-01-01', '2026-12-31'), ['2026-01-01', '2026-12-31']);
  assert.throws(() => resolveDateRange('2026-12-31', '2026-01-01'), (error) => error.status === 400);
  assert.throws(() => resolveDateRange('2026-02-31', '2026-12-31'), (error) => error.status === 400);
});

function fakeDb({ selectRows = [] } = {}) {
  const insertions = [];
  const queue = [...selectRows];
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(queue.shift() || []),
    then: (resolve, reject) => Promise.resolve(queue.shift() || []).then(resolve, reject),
  };
  const insertInto = (target, table) => ({
    values: (rows) => {
      target.push({ table, rows });
      const single = Array.isArray(rows) ? rows[0] : rows;
      return { returning: async () => [{ id: 500 + target.length, ...single }] };
    },
  });
  const fake = {
    insertions,
    select: () => chain,
    insert: (table) => insertInto(insertions, table),
    execute: async () => ({ rows: [] }),
  };
  fake.transaction = async (cb) => {
    const txInsertions = [];
    const tx = {
      ...fake,
      insertions: txInsertions,
      insert: (table) => insertInto(txInsertions, table),
      transaction: fake.transaction,
    };
    const result = await cb(tx);
    insertions.push(...txInsertions);
    return result;
  };
  return fake;
}

async function withApi(fake, run) {
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    req.user = { id: 13, entrepriseId: 13 };
    req.userId = 13;
    req.entrepriseId = 13;
    return runWithDatabaseContext({ db: fake, pool: {} }, next);
  });
  app.use('/api/factures', facturesRouter);
  app.use('/api/depenses', depensesRouter);
  app.use('/api/achats', achatsRouter);
  app.use('/api/comptabilite', comptabiliteRouter);
  app.use('/api/bank-reconciliations', bankReconciliationRouter);
  app.use('/api/tresorerie', tresorerieRouter);
  app.use('/api', liteAccountingRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try { await run(request); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const LIGNE = { description: 'Prestation', quantite: 1, prixUnitaire: 1000 };

test('facture antidatée 2026 : date et numéro sur 2026 conservés', async () => {
  const fake = fakeDb({ selectRows: [[{ id: 119 }], [{ tauxTva: 18 }], []] });
  await withApi(fake, async (request) => {
    const res = await request('POST', '/factures', {
      clientId: 119,
      dateFacture: '2026-03-04',
      dateEcheance: '2026-04-03',
      items: [LIGNE],
    });
    assert.equal(res.status, 201);
    const header = fake.insertions.find((i) => i.table === factures);
    assert.equal(header.rows.dateFacture, '2026-03-04');
    assert.equal(header.rows.dateEcheance, '2026-04-03');
    assert.match(header.rows.numeroFacture, /^FACT-2026-/);
  });
});

test('dates invalides refusées en 400 sur les opérations, rien enregistré', async () => {
  const fake = fakeDb();
  await withApi(fake, async (request) => {
    const cases = [
      ['POST', '/factures', { clientId: 119, dateFacture: '2026-02-31', items: [LIGNE] }],
      ['POST', '/factures/lite-sale', { clientId: 119, dateFacture: '2026-02-31', items: [LIGNE] }],
      ['POST', '/factures/lite-sale', { clientId: 119, dateFacture: '2026-03-04', paiement: { montant: 100, datePaiement: 'pas-une-date' }, items: [LIGNE] }],
      ['POST', '/factures/5/paiement', { montant: 100, modePaiement: 'especes', datePaiement: '2026-02-31' }],
      ['POST', '/depenses/lite-create', { montant: 1000, description: 'Transport', dateDepense: '2026-02-31' }],
      ['PUT', '/depenses/employes/5', { dateEmbauche: '2026-02-31' }],
      ['POST', '/achats/factures', { fournisseurId: 3, dateFacture: '2026-02-31', items: [LIGNE] }],
      ['POST', '/achats/factures/5/paiement', { montant: 100, modePaiement: 'especes', datePaiement: '2026-02-31' }],
      ['POST', '/comptabilite/ecritures', { journalId: 1, dateEcriture: '2026-02-31', lignes: [] }],
      ['POST', '/bank-reconciliations/5/validate', { dateRapprochement: '2026-02-31' }],
      ['POST', '/cheques-clients/5/depot', { compteBancaireId: 2, dateDepot: '2026-02-31' }],
      ['POST', '/factures/5/notes-debit', { dateNote: '2026-02-31', totalHT: 100, compteAjustementId: 1, motif: 'Ajustement' }],
      ['POST', '/tresorerie/solde-ouverture-caisse', { montant: 1000, date: '2026-02-31' }],
    ];
    for (const [method, path, body] of cases) {
      const res = await request(method, path, body);
      assert.equal(res.status, 400, `${method} ${path} devrait refuser la date invalide`);
    }
    assert.equal(fake.insertions.length, 0);
  });
});
