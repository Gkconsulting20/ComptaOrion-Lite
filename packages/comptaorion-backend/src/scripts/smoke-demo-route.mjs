// Fumée HTTP des routes démo — base JETABLE uniquement.
//   DATABASE_URL=... JWT_SECRET=... JWT_REFRESH_SECRET=... node src/scripts/smoke-demo-route.mjs
// Vérifie : sans démo fixe désignée → génération à la demande
// (201, isDemo, fromPool false) ; une fois désignée → 2 clics
// successifs donnent la MÊME entreprise et le MÊME utilisateur
// (démo fixe, rapide) ; le plafond 5/IP/jour (429) ; POST
// /demo/reset remet la démo comme au départ (même entreprise,
// même utilisateur, résumé du seed).
import express from 'express';
import { runWithDatabaseContext } from '../db.js';
import demoRouter from '../routes/demo.js';
import { setPlatformParam } from '../services/trialLifecycle.js';

const app = express();
app.use(express.json());
app.use('/api/auth', demoRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api/auth`;
const post = async (path, ip, token) => {
  const t0 = Date.now();
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ms: Date.now() - t0, body };
};

let failures = 0;
const check = (nom, attendu, obtenu) => {
  const ok = String(attendu) === String(obtenu);
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${nom} — attendu ${attendu}, obtenu ${obtenu}`);
};

// 1) Aucune démo fixe désignée → génération à la demande (repli).
const onDemand = await post('/demo', '203.0.113.50');
check('POST /demo sans démo fixe → 201', 201, onDemand.status);
check('démo isDemo', true, onDemand.body.isDemo);
check('démo fromPool false', false, onDemand.body.fromPool);
check('token présent', true, typeof onDemand.body.token === 'string');
console.log(`      génération à la demande en ${(onDemand.ms / 1000).toFixed(1)} s (entreprise ${onDemand.body.entreprise?.id})`);

// 2) On désigne cette démo comme démo fixe, puis 2 clics successifs
//    (2 IP différentes) doivent donner la MÊME entreprise.
await setPlatformParam('demo_fixe_entreprise_id', onDemand.body.entreprise.id);
const clic1 = await post('/demo', '203.0.113.51');
check('clic 1 démo fixe → 201', 201, clic1.status);
check('clic 1 : même entreprise', onDemand.body.entreprise.id, clic1.body.entreprise?.id);
check('clic 1 : même utilisateur démo', onDemand.body.user.id, clic1.body.user?.id);
check('clic 1 rapide (< 5 s)', true, clic1.ms < 5000);
console.log(`      clic démo fixe en ${clic1.ms} ms (entreprise ${clic1.body.entreprise?.id})`);
const clic2 = await post('/demo', '203.0.113.52');
check('clic 2 démo fixe → 201', 201, clic2.status);
check('clic 2 : même entreprise que clic 1', clic1.body.entreprise?.id, clic2.body.entreprise?.id);
check('clic 2 : même utilisateur que clic 1', clic1.body.user?.id, clic2.body.user?.id);

// 3) Plafond 5/IP/jour : 5 clics avec la même IP → le 6e est refusé.
for (let i = 0; i < 5; i += 1) {
  const r = await post('/demo', '203.0.113.53');
  if (r.status !== 201) { failures += 1; console.log(`FAIL  clic ${i + 1}/5 pour le plafond — statut ${r.status}`); }
}
const sixieme = await post('/demo', '203.0.113.53');
check('6e clic même IP → 429', 429, sixieme.status);
check('code DEMO_RATE_LIMITED', 'DEMO_RATE_LIMITED', sixieme.body.code);

// 4) Reset de la démo fixe (avec le jeton du clic 1) : même
//    entreprise, même utilisateur, seed complet régénéré.
const reset = await post('/demo/reset', '203.0.113.51', clic1.body.token);
check('POST /demo/reset → 201', 201, reset.status);
check('reset : même entreprise', clic1.body.entreprise?.id, reset.body.entreprise?.id);
check('reset : même utilisateur démo', clic1.body.user?.id, reset.body.user?.id);
check('reset : nouveau jeton', true, typeof reset.body.token === 'string');
check('reset : factures du jour régénérées', 2, reset.body.summary?.jour?.factures);
check('reset : ventes TTC 2025', 4413200, reset.body.summary?.ventesTTC);

server.closeAllConnections();
server.close();
console.log(failures === 0 ? '\nFUMÉE ROUTE OK' : `\nFUMÉE ROUTE EN ÉCHEC : ${failures} contrôle(s)`);
process.exit(failures === 0 ? 0 : 1);
