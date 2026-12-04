// Remplissage du pool de démos instantanées — ComptaOrioLite.
//
// À lancer par cron (ex. chaque nuit) sur la machine qui a accès à la
// base Lite : le script crée des entreprises démo neuves (exercice
// 2025 complet + clôture) et les met en stock dans `demo_pool`, pour
// que POST /api/auth/demo attribue une démo en ~2 s au lieu de
// générer l'exercice à la demande.
//
// Usage (depuis packages/comptaorion-backend) :
//   DATABASE_URL="postgresql://..." \
//   JWT_SECRET="..." JWT_REFRESH_SECRET="..." \
//   node src/scripts/refill-demo-pool.js [objectif]
// L'objectif (défaut 5) est le nombre de démos disponibles visé : le
// script ne crée que le complément (stock existant déduit).
// NE JAMAIS pointer DATABASE_URL vers une base autre que la base Lite
// ciblée (en production : la base Neon Lite) — le script CRÉE des
// entreprises démo réelles (jetables, purgées à 7 jours comme toute
// démo, mais bien présentes en base).
import { countAvailablePoolDemos, refillDemoPool } from '../services/demoPool.js';

const target = Number(process.argv[2] || 5);
if (!Number.isSafeInteger(target) || target < 0) {
  console.error('Objectif invalide : un entier >= 0 (nombre de démos disponibles visé).');
  process.exit(2);
}
const before = await countAvailablePoolDemos();
const missing = Math.max(0, target - before);
console.log(`Pool démo Lite : ${before} disponible(s), objectif ${target} → création de ${missing}.`);
if (missing === 0) {
  console.log('Stock suffisant, rien à créer.');
  process.exit(0);
}
const created = await refillDemoPool({ count: missing });
const after = await countAvailablePoolDemos();
console.log(`Créées : ${created.length} démo(s) (entreprises ${created.map((row) => row.entrepriseId).join(', ')}).`);
console.log(`Pool démo Lite : ${after} disponible(s).`);
process.exit(0);
