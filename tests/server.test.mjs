import test from "node:test";
import assert from "node:assert/strict";
import { createCollaborationServer } from "../apps/server/src/index.js";

async function withServer(run) {
  const server = createCollaborationServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const json = (value) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(value)
});

test("health endpoint responds without exposing session data", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "ok");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});

test("owner creates a session and guest joins with invitation token", async () => {
  await withServer(async (base) => {
    const createdResponse = await fetch(`${base}/v1/sessions`, json({ displayName: "Host" }));
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();

    const joinedResponse = await fetch(`${base}/v1/sessions/${created.sessionId}/join`, json({
      displayName: "Guest",
      inviteToken: created.inviteToken
    }));
    assert.equal(joinedResponse.status, 201);
    const joined = await joinedResponse.json();
    assert.equal(joined.role, "viewer");

    const view = await fetch(`${base}/v1/sessions/${created.sessionId}`, {
      headers: { authorization: `Bearer ${created.accessToken}` }
    });
    const body = await view.json();
    assert.equal(view.status, 200);
    assert.equal(body.session.participants.length, 2);
  });
});

test("guest cannot change another participant's role", async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/v1/sessions`, json({ displayName: "Host" }))).json();
    const guest = await (await fetch(`${base}/v1/sessions/${created.sessionId}/join`, json({
      displayName: "Guest", inviteToken: created.inviteToken
    }))).json();

    const response = await fetch(
      `${base}/v1/sessions/${created.sessionId}/participants/${created.participantId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${guest.accessToken}`
        },
        body: JSON.stringify({ role: "viewer" })
      }
    );
    assert.equal(response.status, 403);
  });
});

test("session endpoints reject missing credentials", async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/v1/sessions`, json({ displayName: "Host" }))).json();
    const response = await fetch(`${base}/v1/sessions/${created.sessionId}`);
    assert.equal(response.status, 401);
  });
});

test("invalid invitation cannot join a session", async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/v1/sessions`, json({ displayName: "Host" }))).json();
    const response = await fetch(`${base}/v1/sessions/${created.sessionId}/join`, json({
      displayName: "Intruder", inviteToken: "invalid-invitation-token"
    }));
    assert.equal(response.status, 404);
  });
});
