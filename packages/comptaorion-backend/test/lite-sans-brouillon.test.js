import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Règle QuickBooks (Cap, 17 déc. 2026) : une facture enregistrée est
// comptabilisée immédiatement, une saisie abandonnée n'est pas conservée,
// et aucune mention « brouillon » n'est visible dans Lite.
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('facture fournisseur : enregistrée = validée + écriture, en transaction', () => {
  const src = read('../src/routes/achats.js');
  const post = src.slice(src.indexOf("router.post('/factures'"), src.indexOf("router.put('/factures/:id/valider'"));
  assert.match(post, /db\.transaction/);
  assert.match(post, /statut: 'validee'/);
  assert.match(post, /createEcritureFactureAchat/);
  assert.doesNotMatch(post, /statut: 'brouillon'/);
});

test('facture client : enregistrée = envoyée, jamais brouillon', () => {
  const src = read('../src/routes/factures.js');
  assert.doesNotMatch(src, /statut: 'brouillon'/);
});

test('interface Lite : aucun filtre ni bouton brouillon/valider fournisseur', () => {
  const src = read('../../../artifacts/comptaorion-lite/src/LiteApp.jsx');
  assert.doesNotMatch(src, /Brouillons/);
  assert.doesNotMatch(src, /achats\/factures\/\$\{f\.id\}\/valider/);
});

test('démo : facture récente envoyée, pas de brouillon', () => {
  const src = read('../src/services/demoSeed.js');
  assert.doesNotMatch(src, /statut: 'brouillon'/);
  assert.match(src, /factureRecenteTTC/);
});
