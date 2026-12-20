import { httpServerHandler } from 'cloudflare:node';
import { configurationProblems } from './cloudflare-config.js';
import { createDatabaseContext, runWithDatabaseContext } from './db.js';

let serverReady;

function getServer() {
  if (!serverReady) {
    serverReady = import('./app.js').then(({ default: app }) => {
      app.listen(3000);
      return httpServerHandler({ port: 3000 });
    }).catch((error) => {
      serverReady = undefined;
      console.error('Initialisation du serveur Workers impossible:', error.name, error.message);
      throw error;
    });
  }
  return serverReady;
}

export default {
  // Purge quotidienne (03:00 UTC, voir [triggers] dans wrangler.toml) :
  // démos de plus de 7 jours + essais expirés depuis plus de 30 jours
  // de blocage. GATED par trial_purge_enabled (défaut false) : tant
  // que le paramètre est à false, le run est un dry-run (sélection +
  // journalisation seulement, aucune suppression réelle). Le passage
  // en suppression réelle se fait dans parametres_plateforme, jamais
  // en modifiant le code.
  async scheduled(_event, env, executionContext) {
    let database;
    try {
      database = createDatabaseContext(env.HYPERDRIVE?.connectionString || env.DATABASE_URL, { worker: true, hyperdrive: Boolean(env.HYPERDRIVE?.connectionString) });
      const result = await runWithDatabaseContext(database, async () => {
        const { getPlatformParams, purgeExpiredTrials } = await import('./services/trialLifecycle.js');
        const params = await getPlatformParams();
        return purgeExpiredTrials({
          dryRun: !params.trial_purge_enabled,
          supprimePar: 'systeme:purge-essais',
        });
      });
      console.log(JSON.stringify({ cron: 'purge-essais', ...result, supprimes: result.supprimes?.length, ignores: result.ignores?.length }));
    } catch (error) {
      console.error('ComptaOrion Lite : échec de la purge planifiée.', error?.message || error);
    } finally {
      if (database) {
        executionContext.waitUntil(database.pool.end().catch(() => {
          console.error('ComptaOrion Lite : fermeture du pool PostgreSQL impossible.');
        }));
      }
    }
  },

  async fetch(request, env, executionContext) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    const problems = configurationProblems(env);
    if (problems.length) {
      return Response.json({
        status: 'configuration_required',
        application: 'ComptaOrion Lite',
        problems,
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }

    let database;
    try {
      const server = await getServer();
      database = createDatabaseContext(env.HYPERDRIVE?.connectionString || env.DATABASE_URL, { worker: true, hyperdrive: Boolean(env.HYPERDRIVE?.connectionString) });
      return await runWithDatabaseContext(database, () =>
        server.fetch(request, env, executionContext));
    } catch {
      console.error('ComptaOrion Lite : échec de la requête API sur Workers.');
      return Response.json({ success: false, message: 'Service temporairement indisponible' }, { status: 503 });
    } finally {
      if (database) {
        // The response body may still be streaming; finish outstanding queries
        // without keeping connections alive across Worker requests.
        executionContext.waitUntil(database.pool.end().catch(() => {
          console.error('ComptaOrion Lite : fermeture du pool PostgreSQL impossible.');
        }));
      }
    }
  },
};
