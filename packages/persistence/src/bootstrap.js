import { InMemorySessionRepository } from "./in-memory-session-repository.js";
import { PostgresSessionRepository } from "./postgres-session-repository.js";
import { runMigrations } from "./migrate.js";

export async function createSessionRepositoryFromEnvironment(env = process.env) {
  if (!env.DATABASE_URL) {
    return {
      repository: new InMemorySessionRepository(),
      close: async () => {},
      persistence: "memory"
    };
  }

  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ...(env.PGSSL === "true" ? { ssl: { rejectUnauthorized: true } } : {})
  });

  try {
    await pool.query("SELECT 1");
    if (env.MIGRATE_ON_START === "true") {
      await runMigrations(pool);
    } else {
      const result = await pool.query(
        "SELECT to_regclass('public.collaboration_sessions') AS sessions_table"
      );
      if (!result.rows[0]?.sessions_table) {
        throw new Error(
          "PostgreSQL schema is missing. Apply migrations or set MIGRATE_ON_START=true for a controlled local environment."
        );
      }
    }

    return {
      repository: new PostgresSessionRepository(pool),
      close: () => pool.end(),
      persistence: "postgres"
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
