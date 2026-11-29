import test from "node:test";
import assert from "node:assert/strict";
import {
  createSession, joinSession, leaveSession, changeParticipantRole, canPerform
} from "../packages/sessions/src/index.js";

const initial = () => createSession({
  id: "s-1",
  ownerId: "owner",
  ownerDisplayName: "Owner",
  createdAt: "2026-11-29T12:00:00.000Z"
});

test("creates a session with an owner", () => {
  const session = initial();
  assert.equal(session.status, "active");
  assert.equal(session.participants[0].role, "owner");
});

test("new participants join as viewers by default", () => {
  const session = joinSession(initial(), {
    participantId: "guest",
    displayName: "Guest"
  });
  assert.equal(session.participants[1].role, "viewer");
});

test("prevents duplicate participant identities", () => {
  const session = joinSession(initial(), { participantId: "guest", displayName: "Guest" });
  assert.throws(() => joinSession(session, { participantId: "guest", displayName: "Again" }), /already/);
});

test("only owner can grant editor role", () => {
  const session = joinSession(initial(), { participantId: "guest", displayName: "Guest" });
  assert.throws(() => changeParticipantRole(session, "guest", "guest", "editor"), /Only the session owner/);
  const updated = changeParticipantRole(session, "owner", "guest", "editor");
  assert.equal(updated.participants[1].role, "editor");
});

test("viewer cannot write and editor can write", () => {
  const session = joinSession(initial(), { participantId: "guest", displayName: "Guest" });
  assert.equal(canPerform(session, "guest", "document.write"), false);
  const editor = changeParticipantRole(session, "owner", "guest", "editor");
  assert.equal(canPerform(editor, "guest", "document.write"), true);
});

test("unknown actions are denied by default", () => {
  assert.equal(canPerform(initial(), "owner", "terminal.execute"), false);
});

test("owner leaving closes the session", () => {
  const session = joinSession(initial(), { participantId: "guest", displayName: "Guest" });
  const closed = leaveSession(session, "owner", "2026-11-29T12:30:00.000Z");
  assert.equal(closed.status, "closed");
  assert.equal(closed.participants.length, 0);
  assert.equal(canPerform(closed, "guest", "session.read"), false);
});

test("session updates are immutable", () => {
  const session = initial();
  const joined = joinSession(session, { participantId: "guest", displayName: "Guest" });
  assert.equal(session.participants.length, 1);
  assert.equal(joined.participants.length, 2);
});
