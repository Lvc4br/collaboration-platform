import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../packages/sessions/src/index.js";
import { InMemorySessionRepository } from "../packages/persistence/src/index.js";

const makeSession = (id = "s-1") => createSession({
  id,
  ownerId: "owner",
  ownerDisplayName: "Owner",
  createdAt: "2026-11-29T12:00:00.000Z"
});

test("repository stores session and resolves token identity by hash", async () => {
  const repository = new InMemorySessionRepository();
  await repository.createSession({
    session: makeSession(),
    accessTokenHash: "a".repeat(64),
    inviteTokenHash: "b".repeat(64)
  });
  assert.deepEqual(await repository.getAccessIdentity("a".repeat(64)), {
    sessionId: "s-1",
    participantId: "owner"
  });
  assert.equal((await repository.getSession("s-1")).participants.length, 1);
});

test("repository rejects an invalid invite without creating a participant", async () => {
  const repository = new InMemorySessionRepository();
  await repository.createSession({
    session: makeSession(),
    accessTokenHash: "a".repeat(64),
    inviteTokenHash: "b".repeat(64)
  });
  const joined = await repository.joinSession({
    sessionId: "s-1",
    inviteTokenHash: "c".repeat(64),
    participant: { id: "guest", displayName: "Guest", joinedAt: "2026-11-29T12:01:00.000Z" },
    accessTokenHash: "d".repeat(64)
  });
  assert.equal(joined, null);
  assert.equal((await repository.getSession("s-1")).participants.length, 1);
});

test("repository revokes access when a participant leaves", async () => {
  const repository = new InMemorySessionRepository();
  await repository.createSession({
    session: makeSession(),
    accessTokenHash: "a".repeat(64),
    inviteTokenHash: "b".repeat(64)
  });
  await repository.joinSession({
    sessionId: "s-1",
    inviteTokenHash: "b".repeat(64),
    participant: { id: "guest", displayName: "Guest", joinedAt: "2026-11-29T12:01:00.000Z" },
    accessTokenHash: "d".repeat(64)
  });
  assert.equal(await repository.leaveSession({
    sessionId: "s-1", participantId: "guest", accessTokenHash: "d".repeat(64)
  }), "active");
  assert.equal(await repository.getAccessIdentity("d".repeat(64)), null);
  assert.equal((await repository.getSession("s-1")).participants.length, 1);
});

test("owner departure closes session and revokes all access", async () => {
  const repository = new InMemorySessionRepository();
  await repository.createSession({
    session: makeSession(),
    accessTokenHash: "a".repeat(64),
    inviteTokenHash: "b".repeat(64)
  });
  await repository.joinSession({
    sessionId: "s-1",
    inviteTokenHash: "b".repeat(64),
    participant: { id: "guest", displayName: "Guest", joinedAt: "2026-11-29T12:01:00.000Z" },
    accessTokenHash: "d".repeat(64)
  });
  assert.equal(await repository.leaveSession({
    sessionId: "s-1", participantId: "owner", accessTokenHash: "a".repeat(64)
  }), "closed");
  assert.equal(await repository.getAccessIdentity("d".repeat(64)), null);
  assert.equal((await repository.getSession("s-1")).status, "closed");
});

test("role changes still require the owner in repository layer", async () => {
  const repository = new InMemorySessionRepository();
  await repository.createSession({
    session: makeSession(),
    accessTokenHash: "a".repeat(64),
    inviteTokenHash: "b".repeat(64)
  });
  await repository.joinSession({
    sessionId: "s-1",
    inviteTokenHash: "b".repeat(64),
    participant: { id: "guest", displayName: "Guest", joinedAt: "2026-11-29T12:01:00.000Z" },
    accessTokenHash: "d".repeat(64)
  });
  await assert.rejects(
    repository.changeParticipantRole({ sessionId: "s-1", actorId: "guest", targetId: "guest", role: "editor" }),
    /Only the session owner/
  );
});
