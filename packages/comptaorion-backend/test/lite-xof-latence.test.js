import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeCurrency, normalizeCurrencyText } from '../src/utils/currency.js';
import { createTenantMiddleware } from '../src/utils/rlsPolicies.js';

test('Lite est en XOF partout, anciennes devises normalisées sans conversion', () => {
  assert.equal(normalizeCurrency('FCFA'), 'XOF');
  assert.equal(normalizeCurrency(' cfa '), 'XOF');
  assert.equal(normalizeCurrency('EUR'), 'XOF');
  assert.equal(normalizeCurrency('USD'), 'XOF');
  assert.equal(normalizeCurrency(''), 'XOF');
  assert.equal(normalizeCurrencyText('Services 2 500 FCFA/mois'), 'Services 2 500 XOF/mois');
});

test('le middleware tenant ne fait plus de requête base par appel', async () => {
  const middleware = createTenantMiddleware();
  let called = false;
  await middleware({ entrepriseId: 35 }, {}, () => { called = true; });
  assert.equal(called, true);
});

test('le Worker Neon utilise le WebSocket, pas pg TCP', () => {
  const db = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8');
  assert.match(db, /const isNeon = !hyperdrive && connectionString\.includes\('neon\.tech'\);/);
  assert.match(db, /worker \? globalThis\.WebSocket : ws/);
  assert.doesNotMatch(db, /includes\('neon\.tech'\) && !worker/);
});
