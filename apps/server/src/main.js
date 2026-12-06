import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { createCollaborationServer } from "./index.js";
import { attachRealtime } from "./realtime.js";
import {
  InMemorySessionRepository,
  InMemoryDocumentRepository,
  PostgresSessionRepository,
  PostgresDocumentRepository,
  InMemoryPresenceRepository,
  PostgresPresenceRepository,
  runMigrations
} from "../../../packages/persistence/src/index.js";

const port = Number.parseInt(process.env.PORT ?? "4317", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const storageMode = process.env.COLLABORATION_STORAGE ??
  (process.env.NODE_ENV === "production" ? "postgres" : "memory");
if (!["memory", "postgres"].includes(storageMode)) {
  throw new Error("COLLABORATION_STORAGE must be either memory or postgres.");
}
if (process.env.NODE_ENV === "production" && storageMode !== "postgres") {
  throw new Error("Production deployments must use PostgreSQL persistence.");
}

const maxPendingUpgrades = Number.parseInt(process.env.COLLABORATION_MAX_PENDING_UPGRADES ?? "64", 10);
if (!Number.isInteger(maxPendingUpgrades) || maxPendingUpgrades < 1 || maxPendingUpgrades > 1000) {
  throw new Error("COLLABORATION_MAX_PENDING_UPGRADES must be an integer between 1 and 1000.");
}

const maxConnectionsPerSession = Number.parseInt(process.env.COLLABORATION_MAX_CONNECTIONS_PER_SESSION ?? "32", 10);
if (!Number.isInteger(maxConnectionsPerSession) || maxConnectionsPerSession < 1 || maxConnectionsPerSession > 1000) {
  throw new Error("COLLABORATION_MAX_CONNECTIONS_PER_SESSION must be an integer between 1 and 1000.");
}

const maxTotalConnections = Number.parseInt(process.env.COLLABORATION_MAX_TOTAL_CONNECTIONS ?? "500", 10);
if (!Number.isInteger(maxTotalConnections) || maxTotalConnections < 1 || maxTotalConnections > 5000) {
  throw new Error("COLLABORATION_MAX_TOTAL_CONNECTIONS must be an integer between 1 and 5000.");
}

const poolMax = Number.parseInt(process.env.DATABASE_POOL_MAX ?? "10", 10);
if (storageMode === "postgres" && (!Number.isInteger(poolMax) || poolMax < 3 || poolMax > 100)) {
  throw new Error("DATABASE_POOL_MAX must be an integer between 3 and 100 (two dedicated event listeners plus application queries).");
}

const presenceLeaseMs = Number.parseInt(process.env.COLLABORATION_PRESENCE_LEASE_MS ?? "90000", 10);
if (!Number.isInteger(presenceLeaseMs) || presenceLeaseMs < 10_000 || presenceLeaseMs > 600_000) {
  throw new Error("COLLABORATION_PRESENCE_LEASE_MS must be an integer between 10000 and 600000.");
}

const invitationLifetimeMs = Number.parseInt(process.env.COLLABORATION_INVITATION_LIFETIME_MS ?? "86400000", 10);
if (!Number.isInteger(invitationLifetimeMs) || invitationLifetimeMs < 300_000 || invitationLifetimeMs > 604_800_000) {
  throw new Error("COLLABORATION_INVITATION_LIFETIME_MS must be an integer between 300000 and 604800000.");
}

const accessTokenLifetimeMs = Number.parseInt(process.env.COLLABORATION_ACCESS_TOKEN_LIFETIME_MS ?? "600000", 10);
if (!Number.isInteger(accessTokenLifetimeMs) || accessTokenLifetimeMs < 60_000 || accessTokenLifetimeMs > 3_600_000) {
  throw new Error("COLLABORATION_ACCESS_TOKEN_LIFETIME_MS must be between 60000 and 3600000.");
}

const credentialRefreshEnabledValue = process.env.COLLABORATION_CREDENTIAL_REFRESH_ENABLED ?? "false";
if (!["true", "false"].includes(credentialRefreshEnabledValue)) {
  throw new Error("COLLABORATION_CREDENTIAL_REFRESH_ENABLED must be either true or false.");
}
const credentialRefreshEnabled = credentialRefreshEnabledValue === "true";

const refreshIdleLifetimeMs = Number.parseInt(process.env.COLLABORATION_REFRESH_IDLE_LIFETIME_MS ?? "2592000000", 10);
if (!Number.isInteger(refreshIdleLifetimeMs) || refreshIdleLifetimeMs < 86_400_000 || refreshIdleLifetimeMs > 2_592_000_000) {
  throw new Error("COLLABORATION_REFRESH_IDLE_LIFETIME_MS must be between 86400000 and 2592000000.");
}

const refreshAbsoluteLifetimeMs = Number.parseInt(process.env.COLLABORATION_REFRESH_ABSOLUTE_LIFETIME_MS ?? "7776000000", 10);
if (!Number.isInteger(refreshAbsoluteLifetimeMs) ||
    refreshAbsoluteLifetimeMs < refreshIdleLifetimeMs || refreshAbsoluteLifetimeMs > 7_776_000_000) {
  throw new Error("COLLABORATION_REFRESH_ABSOLUTE_LIFETIME_MS must be at least the inactivity lifetime and no more than 7776000000.");
}

const effectiveAccessTokenLifetimeMs = credentialRefreshEnabled
  ? accessTokenLifetimeMs
  : refreshAbsoluteLifetimeMs;

let pool;
let server;
let realtime;
let shuttingDown = false;

async function start() {
  let repository;
  let documentRepository;
  let presenceRepository;

  if (storageMode === "postgres") {
    const databaseUrl = process.env.DATABASE_URL_FILE
      ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim()
      : process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL or DATABASE_URL_FILE is required when PostgreSQL persistence is enabled.");
    }
    if (!databaseUrl.startsWith("postgres://") && !databaseUrl.startsWith("postgresql://")) {
      throw new Error("PostgreSQL connection URL must use the postgres:// or postgresql:// scheme.");
    }
    pool = new Pool({
      connectionString: databaseUrl,
      max: poolMax,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      application_name: "collaboration-platform-server"
    });
    await pool.query("SELECT 1");
    await runMigrations(pool);
    // Session, document, and presence repositories share one database and pool.
    repository = new PostgresSessionRepository(pool);
    documentRepository = new PostgresDocumentRepository(pool);
    presenceRepository = new PostgresPresenceRepository(pool);
  } else {
    repository = new InMemorySessionRepository();
    documentRepository = new InMemoryDocumentRepository();
    presenceRepository = new InMemoryPresenceRepository();
  }

  server = createCollaborationServer({
    repository,
    invitationLifetimeMs,
    accessTokenLifetimeMs: effectiveAccessTokenLifetimeMs,
    refreshIdleLifetimeMs,
    refreshAbsoluteLifetimeMs,
    onParticipantRoleChanged: (event) => presenceRepository.notifyParticipantRoleChange(event)
  });
  const allowedOrigins = (process.env.COLLABORATION_ALLOWED_ORIGINS ?? "")
    .split(",").map((origin) => origin.trim()).filter(Boolean);
  realtime = attachRealtime(server, {
    repository, documentRepository, presenceRepository,
    allowedOrigins, maxPendingUpgrades, presenceLeaseMs, maxConnectionsPerSession, maxTotalConnections
  });
  // Establish document and presence event listeners before accepting traffic.
  await realtime.ready;
  const host = process.env.HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  process.stdout.write("Collaboration Platform server listening on http://" + host +
    ":" + port + " (storage: " + storageMode + ")" + String.fromCharCode(10));
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write("Received " + signal + "; shutting down.\n");
  await realtime?.close();
  if (server?.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool?.end();
}

process.once("SIGINT", () => void shutdown("SIGINT").then(() => process.exit(0)));
process.once("SIGTERM", () => void shutdown("SIGTERM").then(() => process.exit(0)));

start().catch(async (error) => {
  process.stderr.write("Server startup failed: " + error.message + String.fromCharCode(10));
  await realtime?.close().catch(() => {});
  await pool?.end().catch(() => {});
  process.exitCode = 1;
});
