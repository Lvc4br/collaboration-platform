import test from "node:test";
import assert from "node:assert/strict";
import { createSessionRepositoryFromEnvironment } from "../packages/persistence/src/bootstrap.js";
import { InMemorySessionRepository } from "../packages/persistence/src/in-memory-session-repository.js";

test("environment bootstrap defaults to in-memory persistence without DATABASE_URL", async () => {
  const result = await createSessionRepositoryFromEnvironment({});
  assert.equal(result.persistence, "memory");
  assert.ok(result.repository instanceof InMemorySessionRepository);
  await result.close();
});

test("empty DATABASE_URL does not activate PostgreSQL", async () => {
  const result = await createSessionRepositoryFromEnvironment({ DATABASE_URL: "" });
  assert.equal(result.persistence, "memory");
  await result.close();
});
