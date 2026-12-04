// Fumée HTTP de la route démo — base JETABLE uniquement.
//   DATABASE_URL=... JWT_SECRET=... JWT_REFRESH_SECRET=... node src/scripts/smoke-demo-route.mjs
// Vérifie : POST /api/auth/demo sans stock → génération à la demande
// (201, isDemo, token) ; puis avec stock → attribution du pool
// (fromPool: true, rapide) ; puis le plafond 5/IP/jour (429).
import express from 'express';
import { runWithDatabaseContext } from '../db.js';
import demoRouter from '../routes/demo.js';
import { refillDemoPool } from '../services/demoPool.js';

const app = express();
app.use(express.json());
app.use('/api/auth', demoRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api/auth`;
const post = async (path, ip) => {
  const t0 = Date.now();
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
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

// 1) Stock vide → génération à la demande.
const onDemand = await post('/demo', '203.0.113.50');
check('POST /demo sans stock → 201', 201, onDemand.status);
check('démo isDemo', true, onDemand.body.isDemo);
check('démo fromPool false', false, onDemand.body.fromPool);
check('token présent', true, typeof onDemand.body.token === 'string');
console.log(`      génération à la demande en ${(onDemand.ms / 1000).toFixed(1)} s (entreprise ${onDemand.body.entreprise?.id})`);

// 2) Remplissage puis attribution du pool.
await refillDemoPool({ count: 1 });
const pooled = await post('/demo', '203.0.113.51');
check('POST /demo avec stock → 201', 201, pooled.status);
check('démo fromPool true', true, pooled.body.fromPool);
check('attribution rapide (< 5 s)', true, pooled.ms < 5000);
console.log(`      attribution du pool en ${pooled.ms} ms (entreprise ${pooled.body.entreprise?.id})`);

// 3) Plafond 5/IP/jour : 5 créations avec la même IP → la 6e est refusée.
await refillDemoPool({ count: 5 });
for (let i = 0; i < 5; i += 1) {
  const r = await post('/demo', '203.0.113.52');
  if (r.status !== 201) { failures += 1; console.log(`FAIL  création ${i + 1}/5 pour le plafond — statut ${r.status}`); }
}
const sixieme = await post('/demo', '203.0.113.52');
check('6e création même IP → 429', 429, sixieme.status);
check('code DEMO_RATE_LIMITED', 'DEMO_RATE_LIMITED', sixieme.body.code);

server.closeAllConnections();
server.close();
console.log(failures === 0 ? '\nFUMÉE ROUTE OK' : `\nFUMÉE ROUTE EN ÉCHEC : ${failures} contrôle(s)`);
process.exit(failures === 0 ? 0 : 1);
