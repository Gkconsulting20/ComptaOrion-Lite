// Reset nocturne de la DÉMO FIXE ComptaOrioLite (4 déc. 2026).
//
// Remet l'entreprise démo fixe (paramètre plateforme
// demo_fixe_entreprise_id) exactement comme au départ : wipe du
// contenu sur place (même id d'entreprise, même utilisateur démo),
// restauration de l'identité, plan SYSCOHADA, puis re-seed complet
// (exercice 2025 + clôture + opérations du jour, datées du jour du
// reset). Vérifie ensuite les totaux attendus en base et sort en
// erreur (code 1) en cas d'écart.
//
// Usage (depuis packages/comptaorion-backend) :
//   DATABASE_URL="postgresql://..." \
//   JWT_SECRET="..." JWT_REFRESH_SECRET="..." \
//   node src/scripts/reset-fixed-demo.js
// Le cron 03:00 America/Toronto lance cette commande (voir le
// rapport de la démo fixe pour la procédure complète). Ne JAMAIS
// lancer ce script contre une autre base que la production Lite :
// il écrase le contenu de l'entreprise désignée par le paramètre.
import pg from 'pg';
import { getFixedDemoEntrepriseId, resetFixedDemoEnterprise } from '../services/demoFixe.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL manquant.');
  process.exit(1);
}
if (!process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET) {
  console.error('JWT_SECRET et JWT_REFRESH_SECRET sont requis (jetons de la session démo).');
  process.exit(1);
}

// Totaux attendus après reset (plan figé — voir services/demoSeed.js).
const ATTENDU = {
  facturesVente2025: 36, ventesTTC2025: 4413200,
  facturesAchat2025: 44, achatsTTC2025: 2429620,
  notesFrais2025: 12, tvaPayee: 302580, resultat2025: 1412500,
  jourFactures: 2, jourVentesTTC: 135700, jourEncaissements: 135700,
  jourDepenses: 1, jourDepensesMontant: 15000,
  jourFacturesAchat: 1, jourAchatsTTC: 88500, jourDecaissementsFournisseurs: 30000,
  factureBrouillonTTC: 70800, noteFraisEnAttente: 20000,
  facturesBase: 39, facturesAchatBase: 45, ecrituresBase: 210, clientsBase: 4,
};

let failures = 0;
function check(nom, attendu, obtenu) {
  const ok = String(attendu) === String(obtenu);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${nom} — attendu ${attendu}, obtenu ${obtenu}`);
}

const t0 = Date.now();
const entrepriseId = await getFixedDemoEntrepriseId();
if (!entrepriseId) {
  console.error('Aucune démo fixe désignée (paramètre demo_fixe_entreprise_id absent) : reset annulé.');
  process.exit(1);
}
console.log(`Reset de la démo fixe — entreprise ${entrepriseId}…`);
const reset = await resetFixedDemoEnterprise({ entrepriseId, now: new Date() });
console.log(`Reset fait en ${((Date.now() - t0) / 1000).toFixed(1)} s — même entreprise ${reset.entreprise.id}, même utilisateur ${reset.user.id}`);
const s = reset.summary;
check('factures de vente 2025', ATTENDU.facturesVente2025, s.facturesVente);
check('ventes TTC 2025', ATTENDU.ventesTTC2025, s.ventesTTC);
check('factures achat 2025', ATTENDU.facturesAchat2025, s.facturesAchat);
check('achats TTC 2025', ATTENDU.achatsTTC2025, s.achatsTTC);
check('notes de frais 2025', ATTENDU.notesFrais2025, s.notesFrais);
check('TVA payée', ATTENDU.tvaPayee, s.tvaPayee);
check('résultat 2025', ATTENDU.resultat2025, s.cloture?.resultatNet);
check('factures du jour', ATTENDU.jourFactures, s.jour.factures);
check('ventes TTC du jour', ATTENDU.jourVentesTTC, s.jour.ventesTTC);
check('encaissements du jour', ATTENDU.jourEncaissements, s.jour.encaissements);
check('dépenses du jour', ATTENDU.jourDepenses, s.jour.depenses);
check('montant dépenses du jour', ATTENDU.jourDepensesMontant, s.jour.depensesMontant);
check('factures achat du jour', ATTENDU.jourFacturesAchat, s.jour.facturesAchat);
check('achats TTC du jour', ATTENDU.jourAchatsTTC, s.jour.achatsTTC);
check('décaissements fournisseurs du jour', ATTENDU.jourDecaissementsFournisseurs, s.jour.decaissementsFournisseurs);
check('facture brouillon TTC (récente)', ATTENDU.factureBrouillonTTC, s.recents?.factureBrouillonTTC);
check('note de frais en attente (récente)', ATTENDU.noteFraisEnAttente, s.recents?.noteFraisEnAttente);

// Vérification indépendante en base (le résumé vient du seed lui-même).
const pool = new pg.Pool({ connectionString: DATABASE_URL });
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
const [nbFactures] = await q('SELECT count(*)::int AS n FROM factures WHERE entreprise_id = $1', [entrepriseId]);
check('factures en base (39)', ATTENDU.facturesBase, nbFactures.n);
const [nbFacturesAchat] = await q('SELECT count(*)::int AS n FROM factures_achat WHERE entreprise_id = $1', [entrepriseId]);
check('factures achat en base (45)', ATTENDU.facturesAchatBase, nbFacturesAchat.n);
const [nbEcritures] = await q('SELECT count(*)::int AS n FROM ecritures WHERE entreprise_id = $1', [entrepriseId]);
check('écritures en base (210)', ATTENDU.ecrituresBase, nbEcritures.n);
const [nbClients] = await q('SELECT count(*)::int AS n FROM clients WHERE entreprise_id = $1', [entrepriseId]);
check('clients en base (4)', ATTENDU.clientsBase, nbClients.n);
const [grandLivre] = await q(
  'SELECT coalesce(sum(debit),0)::numeric AS d, coalesce(sum(credit),0)::numeric AS c FROM lignes_ecriture WHERE entreprise_id = $1',
  [entrepriseId],
);
check('grand livre équilibré', Number(grandLivre.d), Number(grandLivre.c));
await pool.end();

console.log(failures === 0
  ? `\nRESET DÉMO FIXE OK (entreprise ${entrepriseId})`
  : `\nRESET DÉMO FIXE EN ÉCHEC : ${failures} contrôle(s) en défaut (entreprise ${entrepriseId})`);
process.exit(failures === 0 ? 0 : 1);
