import test from "node:test";
import assert from "node:assert/strict";
import { createCollaborationServer } from "../apps/server/src/index.js";

async function withServer(run, options = {}) {
  const server = createCollaborationServer(options);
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


test("session creation is rate limited per remote address with Retry-After", async () => {
  await withServer(async (base) => {
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`${base}/v1/sessions`, json({ displayName: `Host ${index}` }));
      assert.equal(response.status, 201);
    }
    const limited = await fetch(`${base}/v1/sessions`, json({ displayName: "Rate limited" }));
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.match((await limited.json()).error, /too many requests/i);
  }, { rateLimits: { createSession: 2 } });
});

test("session joining has an independent rate limit", async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/v1/sessions`, json({ displayName: "Host" }))).json();
    const first = await fetch(`${base}/v1/sessions/${created.sessionId}/join`, json({
      displayName: "Guest one", inviteToken: created.inviteToken
    }));
    assert.equal(first.status, 201);
    const second = await fetch(`${base}/v1/sessions/${created.sessionId}/join`, json({
      displayName: "Guest two", inviteToken: created.inviteToken
    }));
    assert.equal(second.status, 429);
    assert.ok(second.headers.get("retry-after"));
  }, { rateLimits: { joinSession: 1 } });
});

test("legacy compatibility access tokens may use the credential family's absolute lifetime", async () => {
  const compatibilityLifetimeMs = 90 * 24 * 60 * 60 * 1000;
  await withServer(async (base) => {
    const before = Date.now();
    const response = await fetch(`${base}/v1/sessions`, json({ displayName: "Legacy host" }));
    assert.equal(response.status, 201);
    const created = await response.json();
    const lifetime = Date.parse(created.accessExpiresAt) - before;
    assert.ok(Math.abs(lifetime - compatibilityLifetimeMs) < 2_000);
  }, {
    accessTokenLifetimeMs: compatibilityLifetimeMs,
    refreshAbsoluteLifetimeMs: compatibilityLifetimeMs
  });
});

test("access token lifetime cannot exceed the credential family's absolute lifetime", () => {
  assert.throws(
    () => createCollaborationServer({
      accessTokenLifetimeMs: 90 * 24 * 60 * 60 * 1000 + 1,
      refreshAbsoluteLifetimeMs: 90 * 24 * 60 * 60 * 1000
    }),
    /no greater than refreshAbsoluteLifetimeMs/
  );
});

test("invalid HTTP rate-limit configuration is rejected during server creation", () => {
  assert.throws(
    () => createCollaborationServer({ rateLimits: { createSession: 0 } }),
    /positive safe integer/
  );
});
