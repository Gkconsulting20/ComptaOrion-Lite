# Hyperdrive — ComptaOrioLite

État au 20 décembre 2026 : le code reconnaît déjà le binding
`env.HYPERDRIVE`. Sans binding, Lite utilise le pilote Neon WebSocket.
Avec binding, Lite utilise `pg` sur la connexion Hyperdrive, qui garde
les connexions PostgreSQL côté Cloudflare.

Activation par Cap, sans partager de secret dans le chat :

1. Dans Cloudflare, créer une configuration Hyperdrive vers la base Neon
   Lite avec la chaîne de connexion directe Neon.
2. Désactiver le cache des requêtes Hyperdrive pour les lectures
   comptables (`--caching-disabled` avec Wrangler), afin de ne jamais
   servir un solde périmé.
3. Ajouter le binding au Worker `comptaorion-lite` sous le nom exact
   `HYPERDRIVE`, ou ajouter dans `wrangler.toml` :

```toml
[[hyperdrive]]
binding = "HYPERDRIVE"
id = "<identifiant de configuration Hyperdrive>"
```

4. Redéployer, puis mesurer `/api/tableau-bord`, `/api/clients` et
   `/api/factures` avant/après. L'identifiant de configuration n'est pas
   un secret ; la chaîne Neon ne doit jamais être mise dans le dépôt.
