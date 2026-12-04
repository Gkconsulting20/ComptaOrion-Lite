// Suppression de l'entreprise TEST jetable 34 (lot A-Z + lot correctifs A–H) — 4 déc. 2026.
//
// Usage (depuis packages/comptaorion-backend) :
//   echo "<DATABASE_URL>" | node src/scripts/delete-test-entreprise-34.js
// L'URL est lue sur stdin, jamais écrite dans un fichier.
// Gardes : refuse si l'entreprise 34 n'est pas l'entreprise TEST
// (nom + e-mail vérifiés) ; ne touche jamais l'entreprise 35 (démo fixe)
// ni l'entreprise 1 (plateforme). Transaction unique : journal
// suppressions_entreprises + suppression complète (deleteEnterpriseData).
import fs from 'node:fs';

const raw = fs.readFileSync(0, 'utf-8').trim().split(/\s+/)[0];
if (!raw) { console.error('DATABASE_URL manquant sur stdin.'); process.exit(1); }
// Astuce TLD majuscules : force le pilote pg classique (le pilote
// WebSocket Neon échoue via le proxy de la VM).
const url = raw.replace(/\.neon\.tech/i, '.NEON.TECH');
process.env.DATABASE_URL = url;

const { db } = await import('../db.js');
const { sql } = await import('drizzle-orm');
const { deleteEnterpriseData } = await import('../services/trialLifecycle.js');

const TARGET = 34;
const EMAIL_ATTENDU = 'admin+testaz20261203@orionexa.net';

const counts = await db.transaction(async (tx) => {
  const entRows = await tx.execute(sql`SELECT id, nom, email, created_at FROM entreprises WHERE id = ${TARGET}`).then((r) => r?.rows || r || []);
  const ent = entRows[0];
  if (!ent) throw new Error('Entreprise 34 introuvable.');
  if (!String(ent.nom || '').toUpperCase().includes('TEST') || ent.email !== EMAIL_ATTENDU) {
    throw new Error(`Refus : entreprise 34 inattendue (nom=${ent.nom}, email=${ent.email}).`);
  }
  console.log(`Suppression de l'entreprise ${TARGET} (${ent.nom}, ${ent.email})…`);
  await tx.execute(sql`
    INSERT INTO suppressions_entreprises
      (application, entreprise_id, entreprise_nom, entreprise_email, motif,
       date_inscription, date_fin_essai, date_blocage, date_suppression_eligible,
       delai_jours_applique, supprime_par, details)
    VALUES ('comptaorion-lite', ${TARGET}, ${ent.nom}, ${ent.email},
      'manuel_admin', ${ent.created_at || null}, NULL, NULL, NULL, 0, 'admin@orionexa.net',
      '{"motif": "entreprise TEST jetable A-Z 2026-12-03 + lot correctifs A-H, supprimee apres deploiement du lot"}'::jsonb)
  `);
  return deleteEnterpriseData(tx, TARGET, ent.email);
});
console.log('Supprimé :', JSON.stringify(counts, null, 2));

// Vérifications après suppression (hors transaction).
const e34 = await db.execute(sql`SELECT count(*)::int AS n FROM entreprises WHERE id = ${TARGET}`).then((r) => (r?.rows || r || [])[0]);
const u36 = await db.execute(sql`SELECT count(*)::int AS n FROM users WHERE id = 36`).then((r) => (r?.rows || r || [])[0]);
const f35 = await db.execute(sql`SELECT count(*)::int AS n FROM factures WHERE entreprise_id = 35`).then((r) => (r?.rows || r || [])[0]);
console.log(`Vérif : entreprise 34 restante = ${e34?.n}, utilisateur 36 restant = ${u36?.n}, factures démo 35 = ${f35?.n} (attendu 38).`);
if (Number(e34?.n) !== 0 || Number(u36?.n) !== 0 || Number(f35?.n) !== 38) {
  console.error('VÉRIFICATION ÉCHOUÉE.');
  process.exit(1);
}
console.log('OK — entreprise test 34 + utilisateur 36 supprimés, démo 35 intacte.');
process.exit(0);
