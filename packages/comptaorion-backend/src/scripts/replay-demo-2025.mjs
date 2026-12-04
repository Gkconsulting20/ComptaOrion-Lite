// Rejouement de la démo ComptaOrioLite 2025 sur une base JETABLE.
//
// Crée une entreprise démo (exercice 2025 complet + clôture), vérifie
// tous les invariants comptables, teste le pool instantané, puis
// nettoie (suppression des démos créées) — sauf --keep.
//
// Usage (depuis packages/comptaorion-backend) :
//   DATABASE_URL="postgresql://postgres@/lite_demo_test?host=/tmp/pg-lite-demo&port=54399" \
//   JWT_SECRET="test" JWT_REFRESH_SECRET="test" \
//   node src/scripts/replay-demo-2025.mjs [--keep]
// NE JAMAIS pointer DATABASE_URL vers la base live : le script CRÉE
// puis SUPPRIME des entreprises démo (il ne touche à rien d'autre,
// mais la suppression est réelle).
import pg from 'pg';
import { db } from '../db.js';
import { createDemoEnterprise } from '../services/demoSeed.js';
import { refillDemoPool, countAvailablePoolDemos, assignPooledDemo } from '../services/demoPool.js';
import { deleteEnterpriseData } from '../services/trialLifecycle.js';

const KEEP = process.argv.includes('--keep');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

let failures = 0;
function check(nom, attendu, obtenu) {
  const ok = String(attendu) === String(obtenu);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${nom} — attendu ${attendu}, obtenu ${obtenu}`);
  return ok;
}
const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');

// La base jetable est vide : la 1re entreprise créée aurait l'id 1,
// que deleteEnterpriseData refuse de supprimer (garde plateforme).
// On pré-crée donc une entreprise « plateforme » factice (id 1).
await pool.query(
  "INSERT INTO entreprises (id, nom, pays, devise, is_demo) VALUES (1, 'ORIONEXA (test)', 'Togo', 'XOF', false) ON CONFLICT (id) DO NOTHING",
);
await pool.query("SELECT setval('entreprises_id_seq', (SELECT max(id) FROM entreprises))");

const t0 = Date.now();
const demo = await createDemoEnterprise({ countTowardLimit: false, ipAddress: '127.0.0.1' });
const dureeCreation = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`\nDémo créée en ${dureeCreation} s — entreprise ${demo.entreprise.id}, utilisateur ${demo.user.id}`);
const E = demo.entreprise.id;
const s = demo.summary;
console.log('Résumé du seed :', JSON.stringify(s, null, 2).slice(0, 2000));

// --- Totaux attendus de l'exercice (plan figé, voir demoSeed.js).
check('factures de vente', 36, s.facturesVente);
check('ventes HT', 3740000, s.ventesHT);
check('TVA collectée', 673200, s.ventesTVA);
check('ventes TTC', 4413200, s.ventesTTC);
check('factures d’achat', 44, s.facturesAchat);
check('achats HT', 2059000, s.achatsHT);
check('TVA déductible', 370620, s.achatsTVA);
check('achats TTC', 2429620, s.achatsTTC);
check('encaissements clients', 4147400, s.encaissements);
check('décaissements fournisseurs', 2311620, s.decaissementsFournisseurs);
check('avoir TTC', 17700, s.avoirTTC);
check('notes de frais', 12, s.notesFrais);
check('montant notes de frais', 225000, s.notesFraisMontant);
check('déclarations TVA', 12, s.declarationsTva);
check('TVA payée', 302580, s.tvaPayee);
check('chèques reçus', 2, s.chequesRecus);
check('chèques déposés', 1, s.chequesDeposes);
check('résultat net 2025 (clôture)', 1412500, s.cloture?.resultatNet);
check('type de résultat', 'benefice', s.cloture?.typeResultat);

// --- Invariants relus en base.
const [nbFactures] = await q('SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1', [E]);
check('factures en base', 36, nbFactures.n);
const [nbFacturesAchat] = await q('SELECT count(*)::int AS n FROM factures_achat WHERE entreprise_id = $1', [E]);
check('factures achat en base', 44, nbFacturesAchat.n);
const [grandLivre] = await q(
  'SELECT coalesce(sum(debit),0)::numeric AS d, coalesce(sum(credit),0)::numeric AS c FROM lignes_ecriture WHERE entreprise_id = $1',
  [E],
);
check('grand livre équilibré (débits = crédits)', fmt(grandLivre.d), fmt(grandLivre.c));
const [nbEcritures] = await q('SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1', [E]);
console.log(`      écritures : ${nbEcritures.n}`);
const [doublons] = await q(
  "SELECT count(*)::int AS n FROM (SELECT numero_ecriture FROM ecritures WHERE entreprise_id = $1 GROUP BY numero_ecriture HAVING count(*) > 1) x",
  [E],
);
check('numéros d’écriture uniques', 0, doublons.n);
const [soldeClients] = await q('SELECT coalesce(sum(solde_du),0)::numeric AS total FROM clients WHERE entreprise_id = $1', [E]);
check('solde clients total (à recevoir)', 248100, Number(soldeClients.total));
const [soldeFournisseurs] = await q('SELECT coalesce(sum(solde_du),0)::numeric AS total FROM fournisseurs WHERE entreprise_id = $1', [E]);
check('solde fournisseurs total (à payer)', 118000, Number(soldeFournisseurs.total));
const [nbTva] = await q("SELECT count(*)::int AS n, coalesce(sum(montant),0)::numeric AS total FROM declarations_fiscales WHERE entreprise_id = $1 AND type = 'tva' AND statut = 'payée'", [E]);
check('déclarations TVA payées', 12, nbTva.n);
check('montant TVA payée', 302580, Number(nbTva.total));
const [chequeDepose] = await q("SELECT count(*)::int AS n FROM paiements WHERE entreprise_id = $1 AND mode_paiement = 'cheque' AND statut_cheque = 'depose'", [E]);
check('chèque déposé', 1, chequeDepose.n);
const [chequeADeposer] = await q("SELECT count(*)::int AS n FROM paiements WHERE entreprise_id = $1 AND mode_paiement = 'cheque' AND statut_cheque = 'a_deposer'", [E]);
check('chèque à déposer au 31/12', 1, chequeADeposer.n);
const [nbRappro] = await q("SELECT count(*)::int AS n, coalesce(sum(ecart),0)::numeric AS ecart FROM rapprochements_bancaires WHERE entreprise_id = $1 AND statut = 'termine'", [E]);
check('rapprochements terminés', 2, nbRappro.n);
check('écart total des rapprochements', 0, Number(nbRappro.ecart));
const [nonRapprochees] = await q(
  "SELECT count(*)::int AS n FROM transactions_tresorerie WHERE entreprise_id = $1 AND date_transaction <= '2025-12-31' AND rapprochement_id IS NULL AND compte_bancaire_id = (SELECT id FROM comptes_bancaires WHERE entreprise_id = $1 AND type = 'banque' LIMIT 1)",
  [E],
);
check('écritures banque 2025 non rapprochées', 0, nonRapprochees.n);
const [nbNotes] = await q("SELECT count(*)::int AS n FROM depenses WHERE entreprise_id = $1 AND statut = 'remboursée'", [E]);
check('notes de frais remboursées', 12, nbNotes.n);
const [cloture] = await q("SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1 AND numero_ecriture LIKE 'CLO-2025-%'", [E]);
check('écriture de clôture CLO-2025', 1, cloture.n);
const [ouverture] = await q("SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1 AND numero_ecriture LIKE 'AN-2026-%'", [E]);
check('écriture d’ouverture AN-2026', 1, ouverture.n);
// Soldes de trésorerie = solde initial + mouvements.
const comptes = await q('SELECT id, nom_compte, type, solde_initial, solde_actuel FROM comptes_bancaires WHERE entreprise_id = $1 ORDER BY id', [E]);
for (const compte of comptes) {
  const [flux] = await q(
    "SELECT coalesce(sum(CASE WHEN type = 'encaissement' THEN montant ELSE -montant END),0)::numeric AS net FROM transactions_tresorerie WHERE compte_bancaire_id = $1",
    [compte.id],
  );
  const attendu = Number(compte.solde_initial) + Number(flux.net);
  check(`solde ${compte.nom_compte} (${compte.type})`, fmt(attendu), fmt(compte.solde_actuel));
  if (Number(compte.solde_actuel) < 0) { failures += 1; console.log(`FAIL  solde négatif : ${compte.nom_compte}`); }
}
const [entreprise] = await q("SELECT is_demo, debut_annee_fiscale, fin_annee_fiscale FROM entreprises WHERE id = $1", [E]);
check('entreprise is_demo', true, entreprise.is_demo);
check('exercice fiscal début', '2025-01-01', entreprise.debut_annee_fiscale?.toISOString?.().slice(0, 10));
check('exercice fiscal fin', '2025-12-31', entreprise.fin_annee_fiscale?.toISOString?.().slice(0, 10));

// --- Pool instantané.
console.log('\n--- Pool de démos instantanées ---');
const tPool0 = Date.now();
const creees = await refillDemoPool({ count: 2 });
console.log(`Refill : ${creees.length} démo(s) créée(s) en ${((Date.now() - tPool0) / 1000).toFixed(1)} s (entreprises ${creees.map((r) => r.entrepriseId).join(', ')})`);
check('stock après refill', 2, await countAvailablePoolDemos());
const tAssign0 = Date.now();
const attribuee = await assignPooledDemo({ ipAddress: '127.0.0.2', userAgent: 'replay' });
const dureeAssign = Date.now() - tAssign0;
check('attribution depuis le pool', true, Boolean(attribuee?.fromPool));
console.log(`      attribution en ${dureeAssign} ms (entreprise ${attribuee?.entreprise?.id})`);
check('stock après 1 attribution', 1, await countAvailablePoolDemos());
const attribuee2 = await assignPooledDemo({ ipAddress: '127.0.0.3', userAgent: 'replay' });
check('2e attribution', true, Boolean(attribuee2?.fromPool));
check('stock après 2 attributions', 0, await countAvailablePoolDemos());
const vide = await assignPooledDemo({ ipAddress: '127.0.0.4', userAgent: 'replay' });
check('stock vide → null (repli génération)', null, vide);

// --- Nettoyage.
const aSupprimer = [E, ...creees.map((r) => r.entrepriseId)];
if (!KEEP) {
  for (const id of aSupprimer) {
    const [ent] = await q('SELECT email FROM entreprises WHERE id = $1', [id]);
    await db.transaction(async (tx) => { await deleteEnterpriseData(tx, id, ent?.email); });
  }
  const [restes] = await q('SELECT count(*)::int AS n FROM entreprises WHERE id = ANY($1)', [aSupprimer]);
  check('démos nettoyées', 0, restes.n);
  const [restesPool] = await q('SELECT count(*)::int AS n FROM demo_pool WHERE entreprise_id = ANY($1)', [aSupprimer]);
  check('lignes du pool nettoyées', 0, restesPool.n);
  console.log(`\nNettoyage fait (${aSupprimer.length} démo(s) supprimée(s)).`);
} else {
  console.log(`\n--keep : démos conservées (entreprises ${aSupprimer.join(', ')}).`);
}

await pool.end();
console.log(`\n${failures === 0 ? 'REJOUEMENT OK' : `REJOUEMENT EN ÉCHEC : ${failures} contrôle(s) en défaut`} (création démo ${dureeCreation} s)`);
process.exit(failures === 0 ? 0 : 1);
