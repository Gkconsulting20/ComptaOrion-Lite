import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePhotoText } from './photoOcr.js';

test('facture fournisseur : titre générique, TVA avec taux et total TTC', () => {
  const result = parsePhotoText(`
    FACTURE FOURNISSEUR
    Fournisseur : ETS TEST ORIONEXA
    Facture N° FAC-2026-001
    Date : 21/12/2026
    Montant HT : 100 000 XOF
    TVA 18 % : 18 000 XOF
    Total TTC : 118 000 XOF
  `);
  assert.deepEqual(result.draft, {
    description: 'Achat chez ETS TEST ORIONEXA',
    montant: 118000,
    dateDepense: '2026-12-21',
    reference: 'FAC-2026-001',
    fournisseur: 'ETS TEST ORIONEXA',
    devise: 'XOF',
  });
  assert.equal(result.details.montantHT, 100000);
  assert.equal(result.details.montantTVA, 18000);
});

test('reçu : enseigne en première ligne, date en lettres, points de milliers et FCFA', () => {
  const result = parsePhotoText(`
    ETS KOFFI SERVICES
    REÇU N° R-88
    Date 3 janvier 2027
    Objet : Réparation climatisation
    Sous-total HT 50.000
    TVA 18% 9.000 FCFA
    Net à payer 59.000 FCFA
  `);
  assert.equal(result.draft.description, 'Réparation climatisation');
  assert.equal(result.draft.montant, 59000);
  assert.equal(result.draft.dateDepense, '2027-01-03');
  assert.equal(result.draft.reference, 'R-88');
  assert.equal(result.draft.fournisseur, 'ETS KOFFI SERVICES');
  assert.equal(result.draft.devise, 'XOF');
  assert.equal(result.details.montantTVA, 9000);
});

test('ticket : magasin nommé, référence composée et F CFA', () => {
  const result = parsePhotoText(`
    Magasin Awa
    Ticket de caisse
    Référence: TCK/2026/44
    12-12-2026
    TOTAL 12 500 F CFA
  `);
  assert.equal(result.draft.fournisseur, 'Magasin Awa');
  assert.equal(result.draft.reference, 'TCK/2026/44');
  assert.equal(result.draft.montant, 12500);
  assert.equal(result.draft.devise, 'XOF');
});

test('total absent : calcul HT + TVA signalé, champs incertains non inventés', () => {
  const result = parsePhotoText(`
    Fournisseur : Atelier Test
    Total HT : 10 000
    Montant TVA : 1 800
  `);
  assert.equal(result.draft.montant, 11800);
  assert.equal(result.draft.dateDepense, null);
  assert.equal(result.draft.reference, '');
  assert.ok(result.warnings.some((warning) => warning.includes('calculé à partir du HT')));
  assert.ok(result.warnings.some((warning) => warning.includes('date n’a pas été reconnue')));
});

test('incohérence HT + TVA différente du TTC signalée', () => {
  const result = parsePhotoText(`
    Facture N° F-100
    Date : 01/02/2026
    Total HT : 100 000 XOF
    TVA 18 % : 18 000 XOF
    Total TTC : 120 000 XOF
  `);
  assert.equal(result.draft.montant, 120000);
  assert.ok(result.warnings.some((warning) => warning.includes('ne donnent pas le total TTC')));
});
