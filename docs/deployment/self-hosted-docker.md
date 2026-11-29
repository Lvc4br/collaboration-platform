# Self-hosting with Docker Compose

## Status and security boundary

This is a single-host deployment baseline for the pre-alpha collaboration server. It uses PostgreSQL and persistent Docker volumes. It does not provide TLS termination, reverse-proxy authentication, distributed presence, multi-instance fan-out, automated backup scheduling, off-host backup replication, or production security certification.

Do not publish port 4317 directly to the internet. The Compose file binds it to host loopback only.

## Requirements

- Docker Engine with Docker Compose v2.
- Node.js 22+ and npm 10+ on the machine used to generate the secret files (the server itself runs in the Node 22 container).

## First-time setup

From the repository root:

```bash
npm run selfhost:init
docker compose up --build -d
docker compose ps
curl http://127.0.0.1:4317/health
```

The initializer generates a random 256-bit PostgreSQL password and a matching connection URL under `./secrets/`. The secret directory is restricted to the owner (0700); files are read-only (0444) so the non-root container user can read Compose's bind-mounted file secrets. On systems with POSIX permissions, other host users cannot traverse the secret directory. The directory is excluded from Git and Docker build contexts. Do not copy these files into tickets, chat, or source control.

The server reads `DATABASE_URL_FILE` from a mounted Docker secret. PostgreSQL reads its password from `POSTGRES_PASSWORD_FILE`. Migrations run automatically at startup.

The server is published only on `127.0.0.1:4317`. For remote access, configure a TLS reverse proxy on the host and proxy to this loopback address. Terminate TLS at the proxy, use a valid certificate, apply request-size and connection limits, and restrict administrative access. Do not change the Compose port binding to `0.0.0.0` unless you have deliberately designed and secured the network boundary.

## Secret rotation

The initializer refuses to overwrite existing secret files. Running `npm run selfhost:init -- --force` replaces them, but does not change the password already stored inside PostgreSQL. Use that option only before the first deployment or as part of a coordinated database password rotation. After rotation, update both the database role password and the connection URL file before restarting the server.

## Operations

```bash
# Follow server logs
docker compose logs -f server

# Restart after configuration changes
docker compose up -d

# Stop services; persistent database volume is retained
docker compose down

# Create a logical backup
docker compose exec -T database pg_dump -U collaboration collaboration > collaboration-backup.sql

# Restore a backup into an initialized database
cat collaboration-backup.sql | docker compose exec -T database psql -U collaboration -d collaboration
```

Backups contain collaboration data and must be protected like source code and credentials. Test restores before relying on a backup.

`docker compose down -v` removes the database volume and permanently deletes the persisted database unless a separate backup exists.

## Backup and restore\n\nCreate a private custom-format backup (the command refuses to overwrite an existing file):\n\n```bash\nnpm run selfhost:backup\n# Or choose a destination path\nnpm run selfhost:backup -- ./backups/before-upgrade.dump\n```\n\nThe output file is created with owner-only permissions where supported. Copy backups to encrypted off-host storage and define a retention policy; the repository does not schedule backups or encrypt them. A backup contains collaboration data and may include sensitive source code.\n\nTo restore, stop the server first, then run the destructive command with both explicit acknowledgements:\n\n```bash\ndocker compose stop server\nnpm run selfhost:restore -- ./backups/before-upgrade.dump --confirm-replace --server-stopped\ndocker compose start server\ncurl --fail http://127.0.0.1:4317/health\n```\n\nRestore uses PostgreSQL custom-format `pg_restore` in a single transaction and replaces existing database objects. Verify the backup and target before confirming. If restore fails, inspect the database and logs before restarting the application. Test restores periodically in a separate environment.\n\n## Container hardening included

- Server runs as the unprivileged `node` user.
- Read-only root filesystem with a bounded `/tmp` tmpfs.
- All Linux capabilities dropped and `no-new-privileges` enabled.
- PostgreSQL is not published to the host.
- Database credentials are mounted as read-only Compose secrets.
- Health checks gate server startup on database readiness.
- The app is loopback-bound on the host.

## Current limitations

- One server instance only; the realtime room/presence model is in-process.
- No horizontal scaling, distributed pub/sub, or P2P/relay connectivity.
- No built-in TLS, reverse proxy, SSO, account identity, or organization management.
- No automated backup schedule, off-host replication, backup encryption, retention management, or disaster-recovery service.
- No local agent, shared terminal, debugger, or port-forwarding capability.

This guide is a deployment convenience, not a recommendation to expose the pre-alpha service to untrusted networks.
