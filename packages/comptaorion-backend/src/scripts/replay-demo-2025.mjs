// Rejouement de la démo ComptaOrioLite 2025 sur une base JETABLE.
//
// Crée une entreprise démo (exercice 2025 complet + clôture +
// opérations du jour), vérifie tous les invariants comptables, teste
// la DÉMO FIXE (désignation + reset sur place : mutation volontaire
// puis restauration exacte), puis nettoie (suppression de la démo
// créée) — sauf --keep.
//
// Usage (depuis packages/comptaorion-backend) :
//   DATABASE_URL="postgresql://postgres@/lite_demo_test?host=/tmp/pg-lite-demo&port=54399" \
//   JWT_SECRET="test" JWT_REFRESH_SECRET="test" \
//   node src/scripts/replay-demo-2025.mjs [--keep]
// NE JAMAIS pointer DATABASE_URL vers la base live : le script CRÉE
// puis SUPPRIME des entreprises démo (il ne touche à rien d'autre,
// mais la suppression est réelle). La désignation de la démo fixe
// (paramètre demo_fixe_entreprise_id) est posée sur la base JETABLE
// uniquement.
import pg from 'pg';
import { db } from '../db.js';
import { createDemoEnterprise } from '../services/demoSeed.js';
import { getFixedDemoEntrepriseId, resetFixedDemoEnterprise } from '../services/demoFixe.js';
import { deleteEnterpriseData, setPlatformParam } from '../services/trialLifecycle.js';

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
check('factures de vente 2025', 36, s.facturesVente);
check('ventes HT', 3740000, s.ventesHT);
check('TVA collectée', 673200, s.ventesTVA);
check('ventes TTC 2025', 4413200, s.ventesTTC);
check('factures d’achat 2025', 44, s.facturesAchat);
check('achats HT', 2059000, s.achatsHT);
check('TVA déductible', 370620, s.achatsTVA);
check('achats TTC 2025', 2429620, s.achatsTTC);
check('encaissements clients 2025', 4147400, s.encaissements);
check('décaissements fournisseurs', 2311620, s.decaissementsFournisseurs);
check('avoir TTC', 17700, s.avoirTTC);
check('notes de frais 2025', 12, s.notesFrais);
check('montant notes de frais 2025', 225000, s.notesFraisMontant);
check('déclarations TVA', 12, s.declarationsTva);
check('TVA payée', 302580, s.tvaPayee);
check('chèques reçus', 2, s.chequesRecus);
check('chèques déposés', 1, s.chequesDeposes);
check('résultat net 2025 (clôture)', 1412500, s.cloture?.resultatNet);
check('type de résultat', 'benefice', s.cloture?.typeResultat);
// --- Opérations du jour (datées de `now`, régénérées à chaque reset).
const aujourdhui = new Date().toISOString().slice(0, 10);
check('date des opérations du jour', aujourdhui, s.jour.date);
check('factures du jour', 2, s.jour.factures);
check('ventes TTC du jour', 135700, s.jour.ventesTTC);
check('encaissements du jour', 135700, s.jour.encaissements);
check('dépenses du jour', 1, s.jour.depenses);
check('montant dépenses du jour', 15000, s.jour.depensesMontant);
check('factures achat du jour', 1, s.jour.facturesAchat);
check('achats TTC du jour', 88500, s.jour.achatsTTC);
check('décaissements fournisseurs du jour (acompte loyer)', 30000, s.jour.decaissementsFournisseurs);
check('facture brouillon TTC (récente)', 70800, s.recents?.factureBrouillonTTC);
check('note de frais en attente (récente)', 20000, s.recents?.noteFraisEnAttente);

// --- Invariants relus en base (2025 + jour).
const [nbFactures] = await q('SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1', [E]);
check('factures en base (36 + 2 du jour + 1 brouillon)', 39, nbFactures.n);
const [nbFacturesAchat] = await q('SELECT count(*)::int AS n FROM factures_achat WHERE entreprise_id = $1', [E]);
check('factures achat en base (44 + 1 du jour)', 45, nbFacturesAchat.n);
const [grandLivre] = await q(
  'SELECT coalesce(sum(debit),0)::numeric AS d, coalesce(sum(credit),0)::numeric AS c FROM lignes_ecriture WHERE entreprise_id = $1',
  [E],
);
check('grand livre équilibré (débits = crédits)', fmt(grandLivre.d), fmt(grandLivre.c));
const [nbEcritures] = await q('SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1', [E]);
check('écritures en base (201 + 8 du jour + 1 brouillon)', 210, nbEcritures.n);
const [doublons] = await q(
  "SELECT count(*)::int AS n FROM (SELECT numero_ecriture FROM ecritures WHERE entreprise_id = $1 GROUP BY numero_ecriture HAVING count(*) > 1) x",
  [E],
);
check('numéros d’écriture uniques', 0, doublons.n);
const [soldeClients] = await q('SELECT coalesce(sum(solde_du),0)::numeric AS total FROM clients WHERE entreprise_id = $1', [E]);
check('solde clients total (à recevoir, brouillon inclus)', 318900, Number(soldeClients.total));
const [soldeFournisseurs] = await q('SELECT coalesce(sum(solde_du),0)::numeric AS total FROM fournisseurs WHERE entreprise_id = $1', [E]);
check('solde fournisseurs total (à payer, 118 000 + loyer du jour 58 500 après acompte)', 176500, Number(soldeFournisseurs.total));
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
check('notes de frais remboursées (12 + 1 du jour)', 13, nbNotes.n);
const [nbNotesAttente] = await q("SELECT count(*)::int AS n FROM depenses WHERE entreprise_id = $1 AND statut = 'en_attente'", [E]);
check('notes de frais en attente d’approbation', 1, nbNotesAttente.n);
const [nbBrouillon] = await q("SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1 AND statut = 'brouillon'", [E]);
check('factures brouillon', 1, nbBrouillon.n);
const [nbPartielle] = await q("SELECT count(*)::int AS n FROM factures_achat WHERE entreprise_id = $1 AND statut = 'partiellement_payee'", [E]);
check('factures achat partiellement payées', 1, nbPartielle.n);
const [cloture] = await q("SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1 AND numero_ecriture LIKE 'CLO-2025-%'", [E]);
check('écriture de clôture CLO-2025', 1, cloture.n);
const [ouverture] = await q("SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1 AND numero_ecriture LIKE 'AN-2026-%'", [E]);
check('écriture d’ouverture AN-2026', 1, ouverture.n);
const [nbFacturesJour] = await q("SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1 AND date_facture = $2", [E, aujourdhui]);
check('factures datées du jour', 2, nbFacturesJour.n);
const [nbFacturesAchatJour] = await q("SELECT count(*)::int AS n FROM factures_achat WHERE entreprise_id = $1 AND date_facture = $2", [E, aujourdhui]);
check('factures achat datées du jour', 1, nbFacturesAchatJour.n);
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

// --- Démo fixe : désignation + reset sur place.
console.log('\n--- Démo fixe : désignation + reset ---');
await setPlatformParam('demo_fixe_entreprise_id', E);
check('démo fixe désignée', E, await getFixedDemoEntrepriseId());
// Mutation volontaire (ce qu'un visiteur pourrait faire ou casser) :
// un client intrus, un client renommé, les lignes d'une facture du
// jour supprimées. Le reset doit tout restaurer exactement.
await q("INSERT INTO clients (entreprise_id, nom, email, telephone, actif) VALUES ($1, 'Client intrus', 'intrus@demo.test', '+228 00 00 00 00', true)", [E]);
await q("UPDATE clients SET nom = 'CLIENT MODIFIÉ' WHERE entreprise_id = $1 AND id = (SELECT id FROM clients WHERE entreprise_id = $1 ORDER BY id LIMIT 1)", [E, E]);
await q("DELETE FROM facture_items WHERE facture_id IN (SELECT id FROM factures WHERE entreprise_id = $1 AND date_facture = $2 LIMIT 1)", [E, aujourdhui]);
const [nbClientsMut] = await q('SELECT count(*)::int AS n FROM clients WHERE entreprise_id = $1', [E]);
check('clients après mutation (4 + intrus)', 5, nbClientsMut.n);
const tReset0 = Date.now();
const reset = await resetFixedDemoEnterprise({ entrepriseId: E, now: new Date() });
console.log(`Reset en ${((Date.now() - tReset0) / 1000).toFixed(1)} s — même entreprise ${reset.entreprise.id}, même utilisateur ${reset.user.id}`);
check('reset : même entreprise', E, reset.entreprise.id);
check('reset : même utilisateur démo', demo.user.id, reset.user.id);
check('reset : factures de vente 2025', 36, reset.summary.facturesVente);
check('reset : ventes TTC 2025', 4413200, reset.summary.ventesTTC);
check('reset : factures achat 2025', 44, reset.summary.facturesAchat);
check('reset : achats TTC 2025', 2429620, reset.summary.achatsTTC);
check('reset : résultat 2025', 1412500, reset.summary.cloture?.resultatNet);
check('reset : factures du jour', 2, reset.summary.jour.factures);
check('reset : ventes TTC du jour', 135700, reset.summary.jour.ventesTTC);
check('reset : factures achat du jour', 1, reset.summary.jour.facturesAchat);
check('reset : achats TTC du jour', 88500, reset.summary.jour.achatsTTC);
const [nbClientsApres] = await q('SELECT count(*)::int AS n FROM clients WHERE entreprise_id = $1', [E]);
check('clients après reset', 4, nbClientsApres.n);
const [intrus] = await q("SELECT count(*)::int AS n FROM clients WHERE entreprise_id = $1 AND nom = 'Client intrus'", [E]);
check('client intrus supprimé par le reset', 0, intrus.n);
const [modifie] = await q("SELECT count(*)::int AS n FROM clients WHERE entreprise_id = $1 AND nom = 'CLIENT MODIFIÉ'", [E]);
check('nom de client restauré', 0, modifie.n);
const [nbFacturesApres] = await q('SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1', [E]);
check('factures après reset (39)', 39, nbFacturesApres.n);
const [nbLignesJour] = await q("SELECT count(*)::int AS n FROM facture_items WHERE facture_id IN (SELECT id FROM factures WHERE entreprise_id = $1 AND date_facture = $2)", [E, aujourdhui]);
check('lignes des factures du jour restaurées (1 + 1)', 2, nbLignesJour.n);
const [nbEcrituresApres] = await q('SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1', [E]);
check('écritures après reset (210)', 210, nbEcrituresApres.n);

// --- Nettoyage.
const aSupprimer = [E];
if (!KEEP) {
  for (const id of aSupprimer) {
    const [ent] = await q('SELECT email FROM entreprises WHERE id = $1', [id]);
    await db.transaction(async (tx) => { await deleteEnterpriseData(tx, id, ent?.email); });
  }
  const [restes] = await q('SELECT count(*)::int AS n FROM entreprises WHERE id = ANY($1)', [aSupprimer]);
  check('démos nettoyées', 0, restes.n);
  console.log(`\nNettoyage fait (${aSupprimer.length} démo(s) supprimée(s)).`);
} else {
  console.log(`\n--keep : démo conservée (entreprise ${aSupprimer.join(', ')}).`);
}

await pool.end();
console.log(`\n${failures === 0 ? 'REJOUEMENT OK' : `REJOUEMENT EN ÉCHEC : ${failures} contrôle(s) en défaut`} (création démo ${dureeCreation} s)`);
process.exit(failures === 0 ? 0 : 1);
