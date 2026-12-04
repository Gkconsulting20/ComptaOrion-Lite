import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { runWithDatabaseContext } from '../src/db.js';
import { factures, factureItems } from '../src/schema.js';

process.env.JWT_SECRET ||= 'unit-test-access-fixture-not-for-production';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-refresh-fixture-not-for-production';
const { default: facturesRouter } = await import('../src/routes/factures.js');

// Bug A (4 déc. 2026) : POST /api/factures sans description de ligne
// renvoyait 500 ET laissait une facture orpheline sans lignes (l'en-tête
// était inséré avant les lignes, hors transaction ; l'orpheline comptait
// dans le solde client). Correctif : description validée (400) +
// création transactionnelle (en-tête + lignes + écriture).

function fakeDb({ selectRows = [], failItemsInsert = false } = {}) {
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
      if (table === factureItems && failItemsInsert) {
        // Contrainte NOT NULL sur facture_items.description.
        throw new Error('null value in column "description" violates not-null constraint');
      }
      target.push({ table, rows });
      const single = Array.isArray(rows) ? rows[0] : rows;
      return { returning: async () => [{ id: 500 + target.length, ...single }] };
    },
  });
  const fake = {
    insertions,
    select: () => chain,
    insert: (table) => insertInto(insertions, table),
  };
  // Transaction simulée : les insertions faites dans la transaction ne
  // sont validées que si le callback aboutit — sinon elles sont
  // abandonnées (comme un ROLLBACK Postgres).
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

const LIGNE_OK = { description: 'Prestation de conseil', quantite: 1, prixUnitaire: 1000 };

test('bug A : une ligne sans description est refusée en 400, aucune facture créée', async () => {
  // File : client propriétaire trouvé. La validation de la description
  // intervient avant toute insertion.
  const fake = fakeDb({ selectRows: [[{ id: 119 }]] });
  await withApi(fake, async (request) => {
    const res = await request('POST', '/factures', {
      clientId: 119,
      items: [{ quantite: 1, prixUnitaire: 1000 }],
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.message, /description/i);
    assert.equal(fake.insertions.length, 0);
  });
});

test('bug A : une facture valide est créée avec ses lignes (201)', async () => {
  // File : client propriétaire, taux TVA 18 %, aucune facture
  // précédente (numéro FACT-…-0001). Les lectures comptables ensuite
  // renvoient [] (comptes absents dans la base factice) : l'écriture
  // est simplement ignorée avec un avertissement, la facture est
  // créée normalement.
  const fake = fakeDb({ selectRows: [[{ id: 119 }], [{ tauxTva: 18 }], []] });
  await withApi(fake, async (request) => {
    const res = await request('POST', '/factures', {
      clientId: 119,
      items: [LIGNE_OK],
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.success, true);
    const header = fake.insertions.find((i) => i.table === factures);
    assert.ok(header, 'en-tête de facture attendu');
    assert.equal(header.rows.clientId, 119);
    assert.equal(header.rows.totalTTC, '1180.00');
    const lines = fake.insertions.find((i) => i.table === factureItems);
    assert.ok(lines, 'lignes de facture attendues');
    assert.equal(lines.rows[0].factureId, body.data.id);
    assert.equal(lines.rows[0].description, 'Prestation de conseil');
  });
});

test('bug A : si l’insertion des lignes échoue, l’en-tête est annulé (pas d’orpheline)', async () => {
  // File : client propriétaire, taux TVA 18 %, aucune facture
  // précédente. L'insertion des lignes lève (contrainte NOT NULL) :
  // la transaction est abandonnée, l'en-tête ne doit pas subsister.
  const fake = fakeDb({ selectRows: [[{ id: 119 }], [{ tauxTva: 18 }], []], failItemsInsert: true });
  await withApi(fake, async (request) => {
    const res = await request('POST', '/factures', {
      clientId: 119,
      items: [LIGNE_OK],
    });
    assert.equal(res.status, 500);
    assert.equal(fake.insertions.filter((i) => i.table === factures).length, 0);
  });
});
