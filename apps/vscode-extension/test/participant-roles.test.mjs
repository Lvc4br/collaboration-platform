import test from "node:test";
import assert from "node:assert/strict";
import participantRoles from "../src/participant-roles.js";

const { applyParticipantRoles } = participantRoles;

test("participant role reconciliation preserves live presence metadata", () => {
  const current = new Map([
    ["owner-id", {
      participantId: "owner-id", displayName: "Owner", role: "owner",
      state: "focused", connections: 2, self: true
    }],
    ["guest-id", {
      participantId: "guest-id", displayName: "Guest", role: "editor",
      state: "idle", connections: 1, self: false
    }]
  ]);

  const updated = applyParticipantRoles(current, [
    { id: "owner-id", role: "owner" },
    { id: "guest-id", role: "viewer" }
  ]);

  assert.equal(updated.get("owner-id").role, "owner");
  assert.equal(updated.get("owner-id").state, "focused");
  assert.equal(updated.get("owner-id").connections, 2);
  assert.equal(updated.get("owner-id").self, true);
  assert.equal(updated.get("guest-id").role, "viewer");
  assert.equal(updated.get("guest-id").state, "idle");
  assert.equal(updated.get("guest-id").connections, 1);
});

test("participant role reconciliation accepts participantId and ignores unknown or invalid entries", () => {
  const current = new Map([
    ["guest-id", { participantId: "guest-id", role: "viewer", state: "active" }]
  ]);

  const updated = applyParticipantRoles(current, [
    { participantId: "guest-id", role: "editor" },
    { participantId: "unknown-id", role: "owner" },
    { participantId: "guest-id", role: "administrator" }
  ]);

  assert.equal(updated.get("guest-id").role, "editor");
  assert.equal(updated.has("unknown-id"), false);
  assert.equal(current.get("guest-id").role, "viewer");
});
