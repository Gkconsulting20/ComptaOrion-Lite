import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { runWithDatabaseContext } from '../src/db.js';
import {
  DEFAULT_ACCOUNT_CODES,
  accountResultType,
  loadAccountingSettings,
  mergeAccountCodes,
  normalizeAccountingSettings,
  validateAccountCodesInput,
} from '../src/services/accountingSettings.js';
import { getCompteByNumero, resolveCompteChargeLite } from '../src/services/comptabiliteService.js';
import { assertTreasuryBehavior } from '../src/services/tresorerieService.js';

process.env.JWT_SECRET ||= 'unit-test-access-fixture-not-for-production';
process.env.JWT_REFRESH_SECRET ||= 'unit-test-refresh-fixture-not-for-production';
const { default: parametresRouter } = await import('../src/routes/parametres.js');

// Comptes configurables (règle Cap, 11 déc. 2026) : l'utilisateur
// définit ses codes, le logiciel ne bloque aucun code, les défauts
// SYSCOHADA historiques sont conservés.

test('défauts SYSCOHADA historiques conservés (ventes 701, pas de bascule 705)', () => {
  assert.equal(DEFAULT_ACCOUNT_CODES.ventes, '701');
  assert.equal(DEFAULT_ACCOUNT_CODES.clients, '411');
  assert.equal(DEFAULT_ACCOUNT_CODES.fournisseurs, '401');
  assert.equal(DEFAULT_ACCOUNT_CODES.tvaCollectee, '443');
  assert.equal(DEFAULT_ACCOUNT_CODES.tvaDeductible, '445');
  assert.equal(DEFAULT_ACCOUNT_CODES.banque, '52');
  assert.equal(DEFAULT_ACCOUNT_CODES.caisse, '57');
  assert.equal(DEFAULT_ACCOUNT_CODES.achatsServices, '62');
  assert.equal(DEFAULT_ACCOUNT_CODES.resultatBenefice, '120');
  assert.equal(DEFAULT_ACCOUNT_CODES.resultatPerte, '129');
  const settings = normalizeAccountingSettings(null);
  assert.equal(settings.exigerCompteBancaire, false);
  assert.equal(settings.bloquerDecouvertBancaire, false);
});

test('un code défini par l’entreprise remplace le défaut, les autres restent', () => {
  const comptes = mergeAccountCodes({ ventes: '705', clients: '4111', inconnu: '999' });
  assert.equal(comptes.ventes, '705');
  assert.equal(comptes.clients, '4111');
  assert.equal(comptes.fournisseurs, '401');
  assert.equal('inconnu' in comptes, false);
});

test('aucun code bloqué : lettres et séparateurs acceptés, jokers SQL refusés', () => {
  const ok = validateAccountCodesInput({ ventes: 'VT-SERVICES', caisse: 'Caisse.01' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.comptes, { ventes: 'VT-SERVICES', caisse: 'Caisse.01' });
  // Remettre un défaut ne stocke rien.
  assert.deepEqual(validateAccountCodesInput({ ventes: '701' }).comptes, {});
  assert.deepEqual(validateAccountCodesInput({ ventes: '' }).comptes, {});
  assert.equal(validateAccountCodesInput({ ventes: '70%' }).ok, false);
  assert.equal(validateAccountCodesInput({ ventes: 'x'.repeat(51) }).ok, false);
  assert.equal(validateAccountCodesInput({ cleInconnue: '701' }).ok, false);
});

test('charge par catégorie : le compte configuré remplace le défaut', () => {
  assert.equal(resolveCompteChargeLite('Loyer', 'Loyer bureau'), '613');
  const settings = normalizeAccountingSettings({
    comptesConfigurables: { chargeLoyer: '614', autresChargesExternes: '629' },
  });
  assert.equal(resolveCompteChargeLite('Loyer', 'Loyer bureau', settings), '614');
  assert.equal(resolveCompteChargeLite('Divers', 'Frais divers', settings), '629');
});

test('compte configuré hors classes 6/7 : classé dans le résultat', () => {
  const settings = normalizeAccountingSettings({
    comptesConfigurables: { ventes: '999', chargeLoyer: '888' },
  });
  assert.equal(accountResultType(settings, '999'), 'produit');
  assert.equal(accountResultType(settings, '888'), 'charge');
  assert.equal(accountResultType(settings, '701'), 'produit');
  assert.equal(accountResultType(settings, '613'), 'charge');
  assert.equal(accountResultType(settings, '411'), null);
});

test('loadAccountingSettings lit la ligne de l’entreprise, défauts si absente', async () => {
  const executor = {
    query: {
      parametresComptables: {
        findFirst: async () => ({
          comptesConfigurables: { ventes: '705' },
          exigerCompteBancaire: true,
          bloquerDecouvertBancaire: false,
        }),
      },
    },
  };
  const settings = await loadAccountingSettings(13, executor);
  assert.equal(settings.comptes.ventes, '705');
  assert.equal(settings.exigerCompteBancaire, true);

  const sansTable = await loadAccountingSettings(13, {});
  assert.equal(sansTable.comptes.ventes, '701');
  assert.equal(sansTable.exigerCompteBancaire, false);
});

test('getCompteByNumero : le code exact 705 gagne sur le sous-compte 7051', async () => {
  const rows = [
    { id: 2, entrepriseId: 13, numero: '7051', nom: 'Prestations A' },
    { id: 1, entrepriseId: 13, numero: '705', nom: 'Prestations de services' },
  ];
  const chain = {
    from: () => chain,
    where: () => chain,
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  const compte = await getCompteByNumero(13, '705', { select: () => chain });
  assert.equal(compte.id, 1);
});

test('réglage strict : virement sans compte désigné refusé, espèces et défaut acceptés', async () => {
  const strict = {
    query: {
      parametresComptables: {
        findFirst: async () => ({ comptesConfigurables: {}, exigerCompteBancaire: true }),
      },
    },
  };
  await assert.rejects(
    assertTreasuryBehavior({
      entrepriseId: 13, montant: 1000, modePaiement: 'virement', executor: strict,
    }),
    (error) => error.status === 400 && /Compte bancaire requis/.test(error.message),
  );
  await assertTreasuryBehavior({
    entrepriseId: 13, montant: 1000, modePaiement: 'especes', executor: strict,
  });
  await assertTreasuryBehavior({
    entrepriseId: 13, montant: 1000, modePaiement: 'virement', compteBancaireId: 78, executor: strict,
  });
  // Défaut (pas de réglage) : comportement historique, aucun refus.
  await assertTreasuryBehavior({
    entrepriseId: 13, montant: 1000, modePaiement: 'virement', executor: {},
  });
});

test('garde de découvert : décaissement supérieur au solde bancaire refusé si activée', async () => {
  const compte = { id: 78, entrepriseId: 13, type: 'banque', soldeActuel: '5000', actif: true };
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve([compte]),
  };
  const executor = {
    query: {
      parametresComptables: {
        findFirst: async () => ({ comptesConfigurables: {}, bloquerDecouvertBancaire: true }),
      },
    },
    select: () => chain,
  };
  await assert.rejects(
    assertTreasuryBehavior({
      entrepriseId: 13, montant: 9000, modePaiement: 'virement',
      compteBancaireId: 78, executor,
    }),
    (error) => error.status === 400 && /Découvert bancaire bloqué/.test(error.message),
  );
  await assertTreasuryBehavior({
    entrepriseId: 13, montant: 4000, modePaiement: 'virement',
    compteBancaireId: 78, executor,
  });
});

function fakeParametresDb({ existing = null } = {}) {
  const captures = { inserts: [], updates: [] };
  let row = existing;
  const fake = {
    captures,
    select: () => {
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: () => Promise.resolve(row ? [row] : []),
      };
      return chain;
    },
    insert: () => ({
      values: (values) => {
        captures.inserts.push(values);
        row = { id: 1, ...values };
        return { returning: async () => [row] };
      },
    }),
    update: () => ({
      set: (values) => {
        captures.updates.push(values);
        row = { ...row, ...values };
        return { where: () => ({ returning: async () => [row] }) };
      },
    }),
  };
  return fake;
}

async function withParametresApi(fake, run) {
  const app = express();
  app.use(express.json());
  app.use('/api', (req, _res, next) => {
    req.user = { id: 13, entrepriseId: 13 };
    req.entrepriseId = 13;
    return runWithDatabaseContext({ db: fake, pool: {} }, next);
  });
  app.use('/api/parametres', parametresRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/parametres`;
  const request = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  try { await run(request); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /parametres/comptabilite : défauts et définitions pour les Réglages', async () => {
  await withParametresApi(fakeParametresDb(), async (request) => {
    const { status, body } = await request('GET', '/comptabilite');
    assert.equal(status, 200);
    assert.equal(body.data.comptes.ventes, '701');
    assert.equal(body.data.exigerCompteBancaire, false);
    assert.equal(body.data.bloquerDecouvertBancaire, false);
    assert.ok(body.data.definitions.some((d) => d.key === 'ventes' && d.defaultCode === '701'));
  });
});

test('PUT /parametres/comptabilite : seuls les écarts aux défauts sont stockés', async () => {
  const fake = fakeParametresDb();
  await withParametresApi(fake, async (request) => {
    const { status, body } = await request('PUT', '/comptabilite', {
      comptes: { ventes: '705', clients: '411' },
      exigerCompteBancaire: true,
      bloquerDecouvertBancaire: false,
    });
    assert.equal(status, 200);
    assert.equal(body.data.comptes.ventes, '705');
    assert.equal(body.data.exigerCompteBancaire, true);
    assert.deepEqual(fake.captures.inserts[0].comptesConfigurables, { ventes: '705' });
  });
});

test('PUT /parametres/comptabilite : code invalide refusé en 400', async () => {
  await withParametresApi(fakeParametresDb(), async (request) => {
    const { status } = await request('PUT', '/comptabilite', { comptes: { ventes: '70%' } });
    assert.equal(status, 400);
  });
});
