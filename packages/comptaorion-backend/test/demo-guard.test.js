// Démo figée en lecture seule (Cap, 11 déc. 2026) : la garde refuse
// toute écriture sur l'entreprise démo partagée, laisse passer les
// lectures et les POST d'analyse, et ne touche pas les vraies
// entreprises.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDemoWriteBlocked,
  createDemoReadOnlyMiddleware,
  DEMO_READ_ONLY_CODE,
} from '../src/middleware/demoGuard.js';

test('lectures jamais bloquées', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(isDemoWriteBlocked(method, '/api/clients'), false);
    assert.equal(isDemoWriteBlocked(method, '/clients'), false);
  }
});

test('écritures bloquées en démo (avec ou sans préfixe /api)', () => {
  const cas = [
    ['POST', '/api/clients'],
    ['POST', '/factures/lite-sale'],
    ['POST', '/api/factures/12/paiement'],
    ['PUT', '/api/parametres/entreprise'],
    ['PATCH', '/api/clients/3'],
    ['DELETE', '/api/produits/4'],
    ['DELETE', '/api/tresorerie/comptes/2'],
    ['POST', '/api/entreprise/utilisateurs'],
    ['POST', '/api/ai/confirm'],
    ['POST', '/api/fournisseurs/etat-compte/email'],
    ['POST', '/api/auth-security/change-password'],
    ['DELETE', '/api/auth-security/sessions/9'],
    ['POST', '/api/bank-reconciliations'],
    ['POST', '/api/bank-reconciliations/3/validate'],
  ];
  for (const [method, path] of cas) {
    assert.equal(isDemoWriteBlocked(method, path), true, `${method} ${path}`);
  }
});

test('POST de lecture/analyse autorisés en démo', () => {
  const cas = [
    '/api/fournisseurs/etat-compte',
    '/fournisseurs/etat-compte',
    '/api/bank-reconciliations/preview',
    '/api/ai/prepare-local-photo',
    '/api/ai/payment-analysis/7',
  ];
  for (const path of cas) {
    assert.equal(isDemoWriteBlocked('POST', path), false, path);
  }
  // Les mêmes chemins en PUT/DELETE restent bloqués.
  assert.equal(isDemoWriteBlocked('DELETE', '/api/ai/payment-analysis/7'), true);
});

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('middleware : 403 DEMO_READ_ONLY pour une écriture en démo', async () => {
  const mw = createDemoReadOnlyMiddleware({ estDemo: async () => true });
  const res = fakeRes();
  let nextCalled = false;
  await mw(
    { method: 'POST', originalUrl: '/api/clients', user: { entrepriseId: 35 } },
    res,
    () => { nextCalled = true; },
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, DEMO_READ_ONLY_CODE);
});

test('middleware : vraie entreprise et lectures démo passent', async () => {
  const mwReelle = createDemoReadOnlyMiddleware({ estDemo: async () => false });
  let next1 = false;
  await mwReelle(
    { method: 'POST', originalUrl: '/api/clients', user: { entrepriseId: 12 } },
    fakeRes(),
    () => { next1 = true; },
  );
  assert.equal(next1, true);

  let verifications = 0;
  const mwDemo = createDemoReadOnlyMiddleware({
    estDemo: async () => { verifications += 1; return true; },
  });
  let next2 = false;
  await mwDemo(
    { method: 'GET', originalUrl: '/api/tableau-bord', user: { entrepriseId: 35 } },
    fakeRes(),
    () => { next2 = true; },
  );
  assert.equal(next2, true);
  assert.equal(verifications, 0, 'aucune lecture base pour un GET');
});
