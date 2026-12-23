import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createCollaborationServer, drainCollaborationServerRequests } from "./index.js";
import { attachRealtime } from "./realtime.js";
import {
  InMemorySessionRepository,
  InMemoryDocumentRepository,
  PostgresSessionRepository,
  PostgresDocumentRepository,
  InMemoryPresenceRepository,
  SessionOperationCoordinator,
  PostgresPresenceRepository,
  PostgresOutboxRepository,
  PostgresHttpRateLimiter,
  createUpstashStreamsTransport,
  dispatchOutboxBatch,
  runMigrations
} from "../../../packages/persistence/src/index.js";

export function createSerializedDispatcher(dispatch) {
  if (typeof dispatch !== "function") {
    throw new TypeError("dispatch must be a function.");
  }
  let queue = Promise.resolve();
  return (...args) => {
    const operation = queue.then(() => dispatch(...args));
    queue = operation.catch(() => {});
    return operation;
  };
}

export async function closeRuntimeResources(steps) {
  const failures = [];
  for (const { name, close } of steps) {
    try {
      await close();
    } catch (error) {
      failures.push(new Error(`Failed to close ${name}.`, { cause: error }));
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "One or more runtime resources failed to close.");
  }
}

function readInteger(env, name, fallback, { min, max, description = name } = {}) {
  const rawValue = env[name] ?? String(fallback);
  const value = Number(rawValue);
  if (typeof rawValue !== "string" || !/^[0-9]+$/.test(rawValue) ||
      !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${description} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function readRuntimeConfig(env) {
  const storageMode = env.COLLABORATION_STORAGE ??
    (env.NODE_ENV === "production" ? "postgres" : "memory");
  if (!["memory", "postgres"].includes(storageMode)) {
    throw new Error("COLLABORATION_STORAGE must be either memory or postgres.");
  }
  if (env.NODE_ENV === "production" && storageMode !== "postgres") {
    throw new Error("Production deployments must use PostgreSQL persistence.");
  }

  const httpShutdownTimeoutMs = readInteger(env, "COLLABORATION_HTTP_SHUTDOWN_TIMEOUT_MS", 10000, {
    min: 100, max: 120000
  });
  const maxPendingUpgrades = readInteger(env, "COLLABORATION_MAX_PENDING_UPGRADES", 64, {
    min: 1, max: 1000
  });
  const maxPendingMessagesPerGateway = readInteger(
    env, "COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY", 1024, { min: 1, max: 100_000 }
  );
  const maxConnectionsPerSession = readInteger(env, "COLLABORATION_MAX_CONNECTIONS_PER_SESSION", 32, {
    min: 1, max: 1000
  });
  const maxTotalConnections = readInteger(env, "COLLABORATION_MAX_TOTAL_CONNECTIONS", 500, {
    min: 1, max: 5000
  });
  const poolMax = storageMode === "postgres"
    ? readInteger(env, "DATABASE_POOL_MAX", 10, {
      min: 3, max: 100,
      description: "DATABASE_POOL_MAX (two dedicated event listeners plus application queries)"
    })
    : 10;
  const presenceLeaseMs = readInteger(env, "COLLABORATION_PRESENCE_LEASE_MS", 90000, {
    min: 10000, max: 600000
  });
  const invitationLifetimeMs = readInteger(env, "COLLABORATION_INVITATION_LIFETIME_MS", 86400000, {
    min: 300000, max: 604800000
  });
  const accessTokenLifetimeMs = readInteger(env, "COLLABORATION_ACCESS_TOKEN_LIFETIME_MS", 600000, {
    min: 60000, max: 3600000,
    description: "COLLABORATION_ACCESS_TOKEN_LIFETIME_MS"
  });

  const eventTransportMode = env.COLLABORATION_EVENT_TRANSPORT ?? "postgres";
  if (!["postgres", "upstash"].includes(eventTransportMode)) {
    throw new Error("COLLABORATION_EVENT_TRANSPORT must be either postgres or upstash.");
  }
  const outboxDispatchSecret = env.COLLABORATION_OUTBOX_DISPATCH_SECRET;
  const upstashPollIntervalMs = eventTransportMode === "upstash"
    ? readInteger(env, "UPSTASH_REDIS_POLL_INTERVAL_MS", 60_000, {
      min: 1_000, max: 60_000, description: "UPSTASH_REDIS_POLL_INTERVAL_MS"
    })
    : 60_000;
  const upstashGapCheckIntervalMs = eventTransportMode === "upstash"
    ? readInteger(env, "UPSTASH_REDIS_GAP_CHECK_INTERVAL_MS", 60_000, {
      min: 1_000, max: 600_000, description: "UPSTASH_REDIS_GAP_CHECK_INTERVAL_MS"
    })
    : 60_000;
  if (eventTransportMode === "postgres" && outboxDispatchSecret !== undefined) {
    throw new Error("COLLABORATION_OUTBOX_DISPATCH_SECRET is only used with Upstash event transport.");
  }
  if (eventTransportMode === "upstash") {
    if (storageMode !== "postgres") {
      throw new Error("Upstash event transport requires PostgreSQL persistence.");
    }
    if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
      throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required for Upstash event transport.");
    }
    if (typeof outboxDispatchSecret !== "string" || Buffer.byteLength(outboxDispatchSecret) < 32) {
      throw new Error("COLLABORATION_OUTBOX_DISPATCH_SECRET must contain at least 32 bytes for Upstash event transport.");
    }
  }

  const terminalEnabledValue = env.COLLABORATION_TERMINAL_ENABLED ?? "false";
  if (!["true", "false"].includes(terminalEnabledValue)) {
    throw new Error("COLLABORATION_TERMINAL_ENABLED must be either true or false.");
  }
  const terminalEnabled = terminalEnabledValue === "true";

  const credentialRefreshEnabledValue = env.COLLABORATION_CREDENTIAL_REFRESH_ENABLED ?? "false";
  if (!["true", "false"].includes(credentialRefreshEnabledValue)) {
    throw new Error("COLLABORATION_CREDENTIAL_REFRESH_ENABLED must be either true or false.");
  }
  const credentialRefreshEnabled = credentialRefreshEnabledValue === "true";

  const refreshIdleLifetimeMs = readInteger(env, "COLLABORATION_REFRESH_IDLE_LIFETIME_MS", 2592000000, {
    min: 86400000, max: 2592000000
  });
  const refreshAbsoluteLifetimeMs = readInteger(env, "COLLABORATION_REFRESH_ABSOLUTE_LIFETIME_MS", 7776000000, {
    min: refreshIdleLifetimeMs, max: 7776000000,
    description: "COLLABORATION_REFRESH_ABSOLUTE_LIFETIME_MS (at least the inactivity lifetime)"
  });

  return {
    storageMode,
    eventTransportMode,
    outboxDispatchSecret,
    upstashPollIntervalMs,
    upstashGapCheckIntervalMs,
    terminalEnabled,
    httpShutdownTimeoutMs,
    maxPendingUpgrades,
    maxPendingMessagesPerGateway,
    maxConnectionsPerSession,
    maxTotalConnections,
    poolMax,
    presenceLeaseMs,
    invitationLifetimeMs,
    refreshIdleLifetimeMs,
    refreshAbsoluteLifetimeMs,
    effectiveAccessTokenLifetimeMs: credentialRefreshEnabled
      ? accessTokenLifetimeMs
      : refreshAbsoluteLifetimeMs,
    allowedOrigins: (env.COLLABORATION_ALLOWED_ORIGINS ?? "")
      .split(",").map((origin) => origin.trim()).filter(Boolean)
  };
}

/**
 * Build the HTTP server and realtime gateway without binding a network port.
 * The caller owns the listener lifecycle, allowing the same runtime to be
 * used by the self-hosted process bootstrap and a platform-managed entrypoint.
 */
export async function createRuntimeServer({
  env = process.env,
  PoolClass = Pool
} = {}) {
  const config = readRuntimeConfig(env);
  let pool;
  let realtime;
  let server;
  let eventTransport;
  let dispatchOutbox;
  let listOutboxDeadLetters;
  let replayOutboxDeadLetter;
  let httpRateLimiter;

  try {
    let repository;
    let documentRepository;
    let presenceRepository;

    if (config.storageMode === "postgres") {
      const databaseUrl = env.DATABASE_URL_FILE
        ? (await readFile(env.DATABASE_URL_FILE, "utf8")).trim()
        : env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error("DATABASE_URL or DATABASE_URL_FILE is required when PostgreSQL persistence is enabled.");
      }
      if (!databaseUrl.startsWith("postgres://") && !databaseUrl.startsWith("postgresql://")) {
        throw new Error("PostgreSQL connection URL must use the postgres:// or postgresql:// scheme.");
      }
      if (config.eventTransportMode === "upstash") {
        eventTransport = createUpstashStreamsTransport({
          url: env.UPSTASH_REDIS_REST_URL,
          token: env.UPSTASH_REDIS_REST_TOKEN,
          streamKey: env.UPSTASH_REDIS_STREAM_KEY ?? "collaboration:events",
          pubSubEnabled: true,
          pollIntervalMs: config.upstashPollIntervalMs,
          gapCheckIntervalMs: config.upstashGapCheckIntervalMs
        });
      }

      pool = new PoolClass({
        connectionString: databaseUrl,
        max: config.poolMax,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
        application_name: "collaboration-platform-server"
      });
      // node-postgres emits Pool "error" events for idle clients that fail.
      // Always observe them so a transient network/database outage cannot
      // become an unhandled EventEmitter error and crash the process.
      pool.on?.("error", () => {
        process.stderr.write("PostgreSQL idle connection failed; the pool will discard it and reconnect on demand.\n");
      });
      await pool.query("SELECT 1");
      await runMigrations(pool);
      repository = new PostgresSessionRepository(pool);
      httpRateLimiter = new PostgresHttpRateLimiter(pool);
      const outboxEnabled = config.eventTransportMode === "upstash";
      documentRepository = new PostgresDocumentRepository(pool, { outboxEnabled });
      presenceRepository = new PostgresPresenceRepository(pool, { outboxEnabled });
    } else {
      const sessionOperationCoordinator = new SessionOperationCoordinator();
      repository = new InMemorySessionRepository({ operationCoordinator: sessionOperationCoordinator });
      documentRepository = new InMemoryDocumentRepository({
        operationCoordinator: sessionOperationCoordinator,
        authorizeWrite: async ({ sessionId, participantId }) => {
          const session = await repository.getSession(sessionId);
          return session?.status === "active" &&
            session.participants.some((participant) =>
              participant.id === participantId && ["owner", "editor"].includes(participant.role)
            );
        }
      });
      presenceRepository = new InMemoryPresenceRepository();
    }

    if (config.eventTransportMode === "upstash") {
      const outboxRepository = new PostgresOutboxRepository(pool);
      listOutboxDeadLetters = (options) => outboxRepository.listDeadLetters(options);
      replayOutboxDeadLetter = (input) => outboxRepository.replayDeadLetter(input);
      const workerId = randomUUID();
      // All dispatch entry points (HTTP, API callbacks and realtime wakeups)
      // share one process-local queue. A workerId must never represent two
      // concurrent dispatch loops, otherwise an expired lease can be renewed
      // by a later claim and acknowledged by a stale in-flight operation.
      dispatchOutbox = createSerializedDispatcher(() => dispatchOutboxBatch({
        repository: outboxRepository,
        transport: eventTransport,
        workerId,
        limit: 10
      }));
    }

    server = createCollaborationServer({
      repository,
      ...(httpRateLimiter ? { consumeHttpRateLimit: (input) => httpRateLimiter.consume(input) } : {}),
      invitationLifetimeMs: config.invitationLifetimeMs,
      accessTokenLifetimeMs: config.effectiveAccessTokenLifetimeMs,
      refreshIdleLifetimeMs: config.refreshIdleLifetimeMs,
      refreshAbsoluteLifetimeMs: config.refreshAbsoluteLifetimeMs,
      onParticipantRoleChanged: (event) => presenceRepository.notifyParticipantRoleChange(event),
      onParticipantLeft: (event) => presenceRepository.notifyParticipantLeft(event),
      onSessionClosed: (event) => presenceRepository.notifySessionClosed(event),
      onOutboxDispatch: dispatchOutbox,
      onOutboxListDeadLetters: listOutboxDeadLetters,
      onOutboxReplayDeadLetter: replayOutboxDeadLetter,
      outboxDispatchSecret: config.outboxDispatchSecret,
      onReadinessCheck: async () => {
        if (!pool) return true;
        await pool.query({ text: "SELECT 1", query_timeout: 2000 });
        return true;
      }
    });
    realtime = attachRealtime(server, {
      repository,
      documentRepository,
      presenceRepository,
      allowedOrigins: config.allowedOrigins,
      maxPendingUpgrades: config.maxPendingUpgrades,
      maxPendingMessagesPerGateway: config.maxPendingMessagesPerGateway,
      presenceLeaseMs: config.presenceLeaseMs,
      maxConnectionsPerSession: config.maxConnectionsPerSession,
      maxTotalConnections: config.maxTotalConnections,
      terminalEnabled: config.terminalEnabled,
      eventTransport,
      dispatchOutbox
    });

    await realtime.ready;

    let closePromise;
    return {
      server,
      realtime,
      pool,
      eventTransport,
      dispatchOutbox,
      storageMode: config.storageMode,
      close() {
        if (closePromise) return closePromise;
        closePromise = closeRuntimeResources([
          {
            name: "HTTP server",
            close: async () => {
              // Stop accepting new HTTP requests and drain active requests before
              // tearing down realtime subscriptions or the shared database pool.
              let serverCloseFailure;
              if (server.listening) {
                try {
                  await new Promise((resolve, reject) => {
                    let settled = false;
                    let forceCloseTimer;
                    const finish = (error) => {
                      if (settled) return;
                      settled = true;
                      clearTimeout(forceCloseTimer);
                      if (error) reject(error);
                      else resolve();
                    };
                    forceCloseTimer = setTimeout(() => {
                      // Do not let stalled HTTP sockets hold process shutdown forever.
                      // The handler itself may still be completing asynchronous work;
                      // drain that work separately before realtime and persistence close.
                      server.closeAllConnections();
                    }, config.httpShutdownTimeoutMs);
                    server.close(finish);
                  });
                } catch (error) {
                  serverCloseFailure = error;
                }
              }
              await drainCollaborationServerRequests(server);
              if (serverCloseFailure) throw serverCloseFailure;
            }
          },
          { name: "realtime gateway", close: () => realtime.close() },
          { name: "PostgreSQL pool", close: () => pool?.end() }
        ]);
        return closePromise;
      }
    };
  } catch (error) {
    try {
      await closeRuntimeResources([
        { name: "partially initialized realtime gateway", close: () => realtime?.close() },
        { name: "partially initialized event transport", close: () => eventTransport?.close() },
        { name: "partially initialized PostgreSQL pool", close: () => pool?.end() }
      ]);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Runtime initialization failed and one or more cleanup steps also failed.",
        { cause: error }
      );
    }
    throw error;
  }
}
