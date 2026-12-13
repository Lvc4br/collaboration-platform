import { createCollaborationServer } from "./index.js";
import { InMemorySessionRepository, PostgresSessionRepository, runMigrations } from "../../../packages/persistence/src/index.js";

const port = Number.parseInt(process.env.PORT ?? "4317", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

let pool;
let repository = new InMemorySessionRepository();

if (process.env.DATABASE_URL) {
  if (process.env.NODE_ENV === "production" && process.env.DATABASE_SSL !== "true") {
    throw new Error("DATABASE_SSL=true is required when NODE_ENV=production and DATABASE_URL is set.");
  }

  const { Pool } = await import("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number.parseInt(process.env.DATABASE_POOL_MAX ?? "10", 10),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ...(process.env.DATABASE_SSL === "true"
      ? { ssl: { rejectUnauthorized: true } }
      : {})
  });

  try {
    await runMigrations(pool);
    repository = new PostgresSessionRepository(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

const server = createCollaborationServer({ repository });
server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`Collaboration Platform local server listening on http://127.0.0.1:${port}\\n`);
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(async (error) => {
    if (pool) await pool.end();
    if (error) {
      process.stderr.write(`Server shutdown failed: ${error.message}\\n`);
      process.exitCode = 1;
    }
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
