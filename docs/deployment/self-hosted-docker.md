# Self-hosting with Docker Compose

## Status and security boundary

This is a single-host deployment baseline for the pre-alpha collaboration server. It uses PostgreSQL and persistent Docker volumes. An optional Caddy overlay provides automatic public TLS certificates for a domain you control. The server supports PostgreSQL-backed cross-gateway presence, document awareness, participant activity, shared rate limits, and cluster-wide connection admission when multiple server instances use the same database; the supplied Compose file starts one server instance. The baseline does not provide reverse-proxy authentication, automated backup scheduling, off-host backup replication, or production security certification.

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
curl --fail http://127.0.0.1:4317/ready
```

The initializer generates a random 256-bit PostgreSQL password and a matching connection URL under `./secrets/`. The secret directory is restricted to the owner (0700); files are read-only (0444) so the non-root container user can read Compose's bind-mounted file secrets. On systems with POSIX permissions, other host users cannot traverse the secret directory. The directory is excluded from Git and Docker build contexts. Do not copy these files into tickets, chat, or source control.

The server reads `DATABASE_URL_FILE` from a mounted Docker secret. PostgreSQL reads its password from `POSTGRES_PASSWORD_FILE`. Migrations run automatically at startup.

For browser-based WebSocket clients, set `COLLABORATION_ALLOWED_ORIGINS` in `.env` to a comma-separated list of exact trusted origins (scheme and host, including a non-default port when applicable), for example `https://app.example.com`. Requests with an `Origin` header are rejected unless the exact origin is listed. Native clients such as the VS Code extension may omit the header and remain supported. An empty list therefore permits native clients but blocks browser-originated WebSocket handshakes; do not use a wildcard. The gateway also limits simultaneous WebSocket authentication lookups to 64 by default; tune `COLLABORATION_MAX_PENDING_UPGRADES` from 1 to 1000 if your deployment needs a different admission ceiling. Excess concurrent handshakes receive HTTP 503 with `Retry-After: 1` before database authorization lookups begin. The cluster-wide WebSocket caps default to 32 connections per session and 500 total connections across all server instances. Tune `COLLABORATION_MAX_CONNECTIONS_PER_SESSION` (1–1,000) and `COLLABORATION_MAX_TOTAL_CONNECTIONS` (1–5,000) in the deployment environment; PostgreSQL advisory locks and active presence leases coordinate admission across gateways.

The application remains bound to host loopback at `127.0.0.1:4317`; PostgreSQL has no published host port. For optional public HTTPS, configure DNS for a domain you control and use the Caddy overlay below. Do not change the application port binding or publish PostgreSQL.

## Session credential rollout

The Compose file passes the credential settings from `.env` into the server container. Invitation links expire after 24 hours by default (configurable from 5 minutes to 7 days); session owners can rotate or revoke them from the VS Code extension. Existing invitation rows are migrated using their original creation time plus 24 hours, so older invitations may be invalid immediately after migration.

Migration 010 invalidates legacy access tokens. After upgrading, existing participants must rejoin using a valid invitation. Keep `COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false` during the initial rollout; this compatibility mode gives access tokens the configured absolute refresh-family lifetime (90 days by default). Deploy the compatible VS Code extension to every participant first, then set `COLLABORATION_CREDENTIAL_REFRESH_ENABLED=true` to enforce the 10-minute default access-token lifetime. Do not enable short access-token expiry while any participant still uses an older extension that cannot refresh credentials.

The refresh family defaults to 30 days of inactivity and 90 days absolute lifetime. The access/refresh pair is stored together in VS Code SecretStorage; raw tokens are never written to workspace settings or logs. Protect the database and host because credential hashes and session metadata remain security-sensitive.


## Optional public HTTPS with Caddy

Use this only on a host with a public DNS name and inbound TCP ports 80 and 443 (plus UDP 443 for HTTP/3). Point the domain's A/AAAA records to the host before starting Caddy. Copy `.env.example` to `.env` and set `COLLABORATION_DOMAIN` to the exact public hostname you control.

```bash
cp .env.example .env
# Edit .env and set COLLABORATION_DOMAIN
npm run selfhost:init
docker compose -f compose.yaml -f compose.proxy.yaml up --build -d
docker compose -f compose.yaml -f compose.proxy.yaml logs -f caddy
```

Caddy obtains and renews certificates automatically when the domain resolves to this host and the ACME validation ports are reachable. Caddy forwards HTTP and WebSocket traffic to `server:4317` over the private Compose network. The app remains loopback-bound on the host and PostgreSQL remains private. Persisted `caddy-data` and `caddy-config` volumes retain certificates and configuration state.

For local-only use, continue with the base `compose.yaml` and do not start the proxy overlay. The Caddy proxy provides TLS termination, not user authentication, authorization, WAF protection, or a production security certification. Keep the platform's own access controls enabled, restrict host access, and do not expose this pre-alpha service to untrusted users without a separate security review.

## Secret rotation

The initializer refuses to overwrite existing secret files and rejects symbolic links, hard links, and non-regular files in the secret paths, including when `--force` is supplied. It stages both values in exclusive temporary files, synchronizes them before installation, and uses no-overwrite hard links for initial creation or same-directory renames for rotation. Rotation keeps temporary hard-link backups so a failed second replacement can roll back the first; if rollback itself fails, preserve the reported `.secret-backup-*.tmp` files for manual recovery. If cleanup of a staging or backup file fails, the initializer now emits a warning to stderr with the remaining path; inspect and securely remove that file after confirming which secret set is active. The two path replacements are sequential rather than a single filesystem transaction, so stop the server and coordinate rotation rather than rotating while containers are consuming the files.

Running `npm run selfhost:init -- --force` replaces the secret files, but does not change the password already stored inside PostgreSQL. Use that option only before the first deployment or as part of a coordinated database password rotation. After rotation, update the database role password to the generated value and ensure the connection URL matches before restarting the server.

## Operations

```bash
# Follow server logs
docker compose logs -f server

# Restart after configuration changes
docker compose up -d

# Stop services; persistent database volume is retained
docker compose down

Use the guarded `npm run selfhost:backup` and `npm run selfhost:restore` commands documented in the Backup and restore section below.
```

Backups contain collaboration data and must be protected like source code and credentials. Test restores before relying on a backup.

`docker compose down -v` removes the database volume and permanently deletes the persisted database unless a separate backup exists.

## Backup and restore

Create a private custom-format backup (the command refuses to overwrite an existing file):

```bash
npm run selfhost:backup
# Or choose a destination path
npm run selfhost:backup -- ./backups/before-upgrade.dump
```

The output file is created with owner-only permissions where supported. Copy backups to encrypted off-host storage and define a retention policy; the repository does not schedule backups or encrypt them. A backup contains collaboration data and may include sensitive source code.

To restore, stop the server first, then run the destructive command with both explicit acknowledgements:

```bash
docker compose stop server
npm run selfhost:restore -- ./backups/before-upgrade.dump --confirm-replace --server-stopped
docker compose start server
curl --fail http://127.0.0.1:4317/health
```

Restore uses PostgreSQL custom-format `pg_restore` in a single transaction and replaces existing database objects. Verify the backup and target before confirming. If restore fails, inspect the database and logs before restarting the application. Test restores periodically in a separate environment.


### Backup retention (manual or externally scheduled)

The pruning command defaults to a dry run and only considers regular files named `collaboration-*.dump` in the selected directory. It does not follow symlinks and defaults to a 30-day cutoff. Review its output before applying deletions:

```bash
npm run selfhost:backup-prune
npm run selfhost:backup-prune -- ./backups --days=45
# Apply deletion only after reviewing the dry-run output:
npm run selfhost:backup-prune -- ./backups --days=30 --apply
```

Schedule backup creation and pruning separately using a host scheduler (cron on Linux or Task Scheduler on Windows), with the backup job first and pruning only after successful backup checks. Keep an off-host encrypted copy; pruning is not a substitute for tested recovery. The pruner intentionally does not delete arbitrary dumps or CI roundtrip files.


### Realtime connection guard

The realtime gateway limits each session to 32 simultaneous WebSocket connections and the gateway-wide total to 500 by default. When a session reaches this cap, additional connections are closed with a retryable overload code. The server integration can configure the per-session limit (1–1000) and gateway-wide limit (1–5000) through gateway attachment options; the self-hosted runtime currently uses the defaults. This is an operational guard, not a substitute for firewalling, authentication, or distributed capacity controls.

## Container hardening included

- Server runs as the unprivileged `node` user.
- Read-only root filesystem with a bounded `/tmp` tmpfs.
- All Linux capabilities dropped and `no-new-privileges` enabled.
- PostgreSQL is not published to the host.
- Database credentials are mounted as read-only Compose secrets.
- Docker and Compose health checks use `/ready`, which verifies PostgreSQL availability; `/health` and `/live` report process liveness only.
- The app is loopback-bound on the host.

## Current limitations

- The supplied Compose file starts one server instance. Multi-gateway PostgreSQL coordination exists in the server feature line, but this guide does not provide a load balancer or multi-instance operations recipe.
- No P2P/relay connectivity.
- The optional Caddy overlay handles TLS termination only; no SSO, account identity, organization management, or reverse-proxy authentication.
- No automated backup schedule, off-host replication, backup encryption, retention management, or disaster-recovery service.
- The self-hosted server does not host or supervise client-side local agents. The VS Code extension includes an early host-approved shared-shell pilot; the shell process runs on the consenting participant's computer, not in the server container. See the TCC pilot guide for its same-gateway and pipe-based limitations.
- Debugging and port forwarding are not available.

This guide is a deployment convenience, not a recommendation to expose the pre-alpha service to untrusted networks.
