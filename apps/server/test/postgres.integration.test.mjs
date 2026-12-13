import test from "node:test";
import { once } from "node:events";
import { WebSocket } from "ws";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createCollaborationServer } from "../src/index.js";
import { attachRealtime } from "../src/realtime.js";
import { createEnvelope } from "../../../packages/protocol/src/index.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";
import {
  PostgresDocumentRepository,
  PostgresPresenceRepository,
  PostgresSessionRepository,
  runMigrations
} from "../../../packages/persistence/src/index.js";

const databaseUrl = process.env.COLLABORATION_TEST_DATABASE_URL;


function nextSocketMessage(socket, type, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for PostgreSQL realtime message: ${type}.`));
    }, timeoutMs);
    const onMessage = (data) => {
      const message = JSON.parse(data.toString());
      if (message.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`WebSocket closed before ${type} (code ${code}): ${reason.toString()}`));
    };
    socket.on("message", onMessage);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

test("PostgreSQL migrations and document journal preserve durable session-scoped updates", {
  skip: !databaseUrl,
  timeout: 30000
}, async () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = "collab_test_" + randomUUID().replaceAll("-", "");
  let scopedPool;

  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    scopedPool = new Pool({
      connectionString: databaseUrl,
      max: 8,
      options: "-c search_path=" + schema
    });

    assert.deepEqual(await runMigrations(scopedPool), [
      "001_initial.sql", "002_document_journal.sql", "003_document_snapshots.sql", "004_presence_leases.sql", "005_presence_delete_notifications.sql", "006_document_awareness_leases.sql", "007_presence_activity_leases.sql", "008_realtime_rate_limits.sql", "009_invitation_expiry.sql", "010_session_credential_families.sql", "011_event_outbox.sql", "012_event_aggregate_sequences.sql", "013_document_snapshot_zero_sequence.sql", "014_outbox_dead_letter_audit.sql"
    ]);
    assert.deepEqual(await runMigrations(scopedPool), []);

    const sessionId = randomUUID();
    await scopedPool.query(
      "INSERT INTO collaboration_sessions (id, status, created_at) VALUES ($1, 'active', NOW())",
      [sessionId]
    );

    const participantId = randomUUID();
    await scopedPool.query(
      `INSERT INTO session_participants (session_id, id, display_name, role, joined_at)
       VALUES ($1, $2, 'Presence tester', 'editor', NOW())`,
      [sessionId, participantId]
    );

    const presence = new PostgresPresenceRepository(scopedPool);
    const rateLimitAdapters = Array.from({ length: 4 }, () => new PostgresPresenceRepository(scopedPool));
    const rateLimitAttempts = await Promise.all(Array.from({ length: 64 }, (_, index) =>
      rateLimitAdapters[index % rateLimitAdapters.length].consumeRateLimit({
        sessionId, participantId, eventType: "document.update", limit: 12
      })
    ));
    const acceptedRateLimitAttempts = rateLimitAttempts.filter(Boolean).length;
    const rateLimitBuckets = await scopedPool.query(
      `SELECT hit_count FROM collaboration_realtime_rate_limit_buckets
       WHERE session_id = $1 AND participant_id = $2 AND event_type = 'document.update'`,
      [sessionId, participantId]
    );
    assert.ok(rateLimitBuckets.rows.length >= 1);
    assert.ok(rateLimitBuckets.rows.every((row) => row.hit_count <= 12),
      "no fixed-minute bucket may exceed the shared participant budget");
    assert.equal(acceptedRateLimitAttempts,
      rateLimitBuckets.rows.reduce((total, row) => total + row.hit_count, 0),
      "concurrent requests across independent adapters must match committed bucket counts");

    const sessionAdmissionGateways = Array.from({ length: 48 }, () => randomUUID());
    const sessionAdmissionResults = await Promise.allSettled(
      sessionAdmissionGateways.map((gatewayId) => presence.joinPresence({
        gatewayId, connectionId: randomUUID(), sessionId, participantId,
        displayName: "Admission tester", role: "editor",
        maxConnectionsPerSession: 8, maxTotalConnections: 100
      }))
    );
    assert.equal(sessionAdmissionResults.filter((result) => result.status === "fulfilled").length, 8);
    assert.ok(sessionAdmissionResults.filter((result) => result.status === "rejected")
      .every((result) => result.reason.code === "PRESENCE_CAPACITY_REACHED" && result.reason.scope === "session"));
    await Promise.all(sessionAdmissionGateways.map((gatewayId) => presence.removeGateway({ gatewayId })));

    const globalAdmissionGateways = Array.from({ length: 32 }, () => randomUUID());
    const globalAdmissionResults = await Promise.allSettled(
      globalAdmissionGateways.map((gatewayId) => presence.joinPresence({
        gatewayId, connectionId: randomUUID(), sessionId, participantId,
        displayName: "Admission tester", role: "editor",
        maxConnectionsPerSession: 100, maxTotalConnections: 6
      }))
    );
    assert.equal(globalAdmissionResults.filter((result) => result.status === "fulfilled").length, 6);
    assert.ok(globalAdmissionResults.filter((result) => result.status === "rejected")
      .every((result) => result.reason.code === "PRESENCE_CAPACITY_REACHED" && result.reason.scope === "global"));
    await Promise.all(globalAdmissionGateways.map((gatewayId) => presence.removeGateway({ gatewayId })));

    const gatewayA = randomUUID();
    const gatewayB = randomUUID();
    const connectionA = randomUUID();
    const connectionB = randomUUID();
    await presence.joinPresence({
      gatewayId: gatewayA, connectionId: connectionA, sessionId, participantId,
      displayName: "Presence tester", role: "editor"
    });
    await presence.joinPresence({
      gatewayId: gatewayB, connectionId: connectionB, sessionId, participantId,
      displayName: "Presence tester", role: "editor"
    });
    assert.deepEqual(await presence.listActive({ sessionId }), [{
      participantId, displayName: "Presence tester", role: "editor", connections: 2, state: "active"
    }]);
    const cursorA = { documentUri: "file:///workspace/a.ts", line: 4, character: 9 };
    const cursorB = { documentUri: "file:///workspace/b.ts", line: 8, character: 2 };
    assert.equal(await presence.setActivity({
      gatewayId: gatewayA, connectionId: connectionA, sessionId, participantId,
      state: "idle", cursor: cursorA
    }), true);
    assert.equal(await presence.setActivity({
      gatewayId: gatewayB, connectionId: connectionB, sessionId, participantId,
      state: "focused", cursor: cursorB
    }), true);
    assert.deepEqual(await presence.listActive({ sessionId }), [{
      participantId, displayName: "Presence tester", role: "editor", connections: 2,
      state: "focused", cursor: cursorB
    }]);
    assert.deepEqual(await presence.heartbeat({ gatewayId: gatewayA, connectionIds: [connectionA] }), [connectionA]);
    assert.deepEqual(await presence.leavePresence({ gatewayId: gatewayB, connectionId: connectionB }), {
      removed: true, sessionId, participantId
    });
    assert.deepEqual(await presence.listActive({ sessionId }), [{
      participantId, displayName: "Presence tester", role: "editor", connections: 1,
      state: "idle", cursor: cursorA
    }]);
    assert.equal(await presence.removeGateway({ gatewayId: gatewayA }), 1);
    assert.deepEqual(await presence.listActive({ sessionId }), []);

    const expiringGateway = randomUUID();
    const expiringConnection = randomUUID();
    await presence.joinPresence({
      gatewayId: expiringGateway, connectionId: expiringConnection, sessionId, participantId,
      displayName: "Presence tester", role: "editor"
    });
    await scopedPool.query(
      `UPDATE collaboration_presence_leases SET lease_expires_at = NOW() - INTERVAL '1 second'
       WHERE gateway_id = $1 AND connection_id = $2`,
      [expiringGateway, expiringConnection]
    );
    assert.equal(await presence.expireLeases(), 1);
    assert.deepEqual(await presence.listActive({ sessionId }), []);

    const listenerA = new PostgresPresenceRepository(scopedPool);
    const listenerB = new PostgresPresenceRepository(scopedPool);
    let resolveEventA;
    let resolveEventB;
    const eventA = new Promise((resolve) => { resolveEventA = resolve; });
    const eventB = new Promise((resolve) => { resolveEventB = resolve; });
    const unsubscribeA = await listenerA.subscribe(resolveEventA);
    const unsubscribeB = await listenerB.subscribe(resolveEventB);
    const notifyGateway = randomUUID();
    const notifyConnection = randomUUID();
    await presence.joinPresence({
      gatewayId: notifyGateway, connectionId: notifyConnection, sessionId, participantId,
      displayName: "Presence tester", role: "editor"
    });
    const [receivedA, receivedB] = await Promise.all([
      Promise.race([eventA, new Promise((_, reject) => setTimeout(() => reject(new Error("Presence event timed out on listener A.")), 5_000))]),
      Promise.race([eventB, new Promise((_, reject) => setTimeout(() => reject(new Error("Presence event timed out on listener B.")), 5_000))])
    ]);
    assert.deepEqual(receivedA, { sessionId, participantId });
    assert.deepEqual(receivedB, { sessionId, participantId });
    await presence.removeGateway({ gatewayId: notifyGateway });
    await unsubscribeA();
    await unsubscribeB();

    const cascadeGateway = randomUUID();
    const cascadeConnection = randomUUID();
    await presence.joinPresence({
      gatewayId: cascadeGateway, connectionId: cascadeConnection, sessionId, participantId,
      displayName: "Presence tester", role: "editor"
    });
    assert.equal(await presence.setActivity({
      gatewayId: cascadeGateway, connectionId: cascadeConnection, sessionId, participantId,
      state: "focused",
      cursor: { documentUri: "file:///workspace/src-main.ts", line: 12, character: 4 }
    }), true);
    const awarenessDocumentId = "src-main.ts";
    const awarenessState = { cursor: { line: 12, character: 4 } };
    assert.equal(await presence.setAwareness({
      gatewayId: cascadeGateway, connectionId: cascadeConnection, sessionId, participantId,
      documentId: awarenessDocumentId, state: awarenessState
    }), true);
    assert.deepEqual((await presence.listAwareness({ sessionId, documentId: awarenessDocumentId })).map((item) => item.state), [
      awarenessState
    ]);

    const limiterA = new PostgresPresenceRepository(scopedPool);
    const limiterB = new PostgresPresenceRepository(scopedPool);
    const rateLimitInput = {
      sessionId, participantId, eventType: "document.close", limit: 2
    };
    assert.equal(await limiterA.consumeRateLimit(rateLimitInput), true);
    assert.equal(await limiterB.consumeRateLimit(rateLimitInput), true);
    assert.equal(await limiterA.consumeRateLimit(rateLimitInput), false);

    const cascadeListener = new PostgresPresenceRepository(scopedPool);
    let resolveCascadeEvent;
    let resolveAwarenessCascadeEvent;
    const cascadeEvent = new Promise((resolve) => { resolveCascadeEvent = resolve; });
    const awarenessCascadeEvent = new Promise((resolve) => { resolveAwarenessCascadeEvent = resolve; });
    const unsubscribeCascade = await cascadeListener.subscribe((event) => {
      if (event.type === "awareness") resolveAwarenessCascadeEvent(event);
      else resolveCascadeEvent(event);
    });
    await scopedPool.query(
      "DELETE FROM session_participants WHERE session_id = $1 AND id = $2",
      [sessionId, participantId]
    );
    const [cascadeNotification, awarenessCascadeNotification] = await Promise.all([
      Promise.race([
        cascadeEvent,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Presence cascade notification timed out.")), 5_000))
      ]),
      Promise.race([
        awarenessCascadeEvent,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Awareness cascade notification timed out.")), 5_000))
      ])
    ]);
    assert.deepEqual(cascadeNotification, { sessionId, participantId });
    assert.deepEqual(awarenessCascadeNotification, {
      type: "awareness", sessionId, participantId,
      documentId: awarenessDocumentId, gatewayId: cascadeGateway
    });
    assert.deepEqual(await presence.listActive({ sessionId }), []);
    assert.deepEqual(await presence.listAwareness({ sessionId, documentId: awarenessDocumentId }), []);
    const remainingActivity = await scopedPool.query(
      "SELECT COUNT(*)::int AS count FROM collaboration_presence_activity_leases WHERE gateway_id = $1",
      [cascadeGateway]
    );
    assert.equal(remainingActivity.rows[0].count, 0);
    const remainingRateLimits = await scopedPool.query(
      "SELECT COUNT(*)::int AS count FROM collaboration_realtime_rate_limit_buckets WHERE session_id = $1 AND participant_id = $2",
      [sessionId, participantId]
    );
    assert.equal(remainingRateLimits.rows[0].count, 0);
    await unsubscribeCascade();

    const documents = new PostgresDocumentRepository(scopedPool);
    await documents.ensureDocument({ sessionId, documentId: "workspace-main" });

    const update = Uint8Array.from([1, 2, 3, 4]);
    assert.deepEqual(
      await documents.appendUpdate({
        sessionId,
        documentId: "workspace-main",
        updateId: "update-1",
        update
      }),
      { stored: true, duplicate: false, sequence: 1 }
    );
    assert.deepEqual(
      await documents.appendUpdate({
        sessionId,
        documentId: "workspace-main",
        updateId: "update-1",
        update
      }),
      { stored: false, duplicate: true, sequence: 1 }
    );
    await assert.rejects(
      documents.appendUpdate({
        sessionId,
        documentId: "workspace-main",
        updateId: "update-1",
        update: Uint8Array.from([9, 9, 9])
      }),
      /different payload/
    );
    await assert.rejects(
      documents.appendUpdate({
        sessionId,
        documentId: "missing-document",
        updateId: "update-2",
        update
      }),
      /not been initialized/
    );

    const replay = await documents.getUpdates({ sessionId, documentId: "workspace-main" });
    assert.equal(replay.length, 1);
    assert.deepEqual([...replay[0].update], [...update]);

    const snapshot = Uint8Array.from([7, 7, 7]);
    assert.deepEqual(await documents.compactDocument({
      sessionId, documentId: "workspace-main", snapshot, throughSequence: replay[0].sequence
    }), { compacted: true, removedUpdates: 1, sequence: replay[0].sequence });
    const restored = await documents.getDocumentSnapshot({ sessionId, documentId: "workspace-main" });
    assert.deepEqual([...restored.snapshot], [...snapshot]);
    assert.equal(restored.sequence, replay[0].sequence);
    assert.deepEqual(await documents.getUpdates({ sessionId, documentId: "workspace-main" }), []);
    assert.deepEqual(await documents.appendUpdate({
      sessionId, documentId: "workspace-main", updateId: "update-1", update
    }), { stored: false, duplicate: true, sequence: replay[0].sequence });
    await assert.rejects(documents.appendUpdate({
      sessionId, documentId: "workspace-main", updateId: "update-1",
      update: Uint8Array.from([8, 8, 8]), expectedSequence: replay[0].sequence
    }), /different payload/);

    const nextUpdate = Uint8Array.from([5, 6]);
    await assert.rejects(documents.appendUpdate({
      sessionId, documentId: "workspace-main", updateId: "stale-update",
      update: nextUpdate, expectedSequence: 0
    }), /replica is stale/);
    const next = await documents.appendUpdate({
      sessionId, documentId: "workspace-main", updateId: "update-2", update: nextUpdate,
      expectedSequence: replay[0].sequence
    });
    const afterSnapshot = await documents.getUpdates({ sessionId, documentId: "workspace-main" });
    assert.equal(afterSnapshot.length, 1);
    assert.equal(afterSnapshot[0].sequence, next.sequence);

    const transferredUpdate = Uint8Array.from([10, 11, 12, 13]);
    const transferredSnapshot = Uint8Array.from([20, 21, 22, 23, 24]);
    const transferId = randomUUID();
    const transferredSequence = next.sequence + 1;
    assert.deepEqual(await documents.storeSnapshot({
      sessionId, documentId: "workspace-main", transferId,
      update: transferredUpdate, snapshot: transferredSnapshot, expectedSequence: next.sequence
    }), { stored: true, duplicate: false, sequence: transferredSequence });
    assert.deepEqual(await documents.getUpdates({ sessionId, documentId: "workspace-main" }), []);
    const transferredRestore = await documents.getDocumentSnapshot({ sessionId, documentId: "workspace-main" });
    assert.deepEqual([...transferredRestore.snapshot], [...transferredSnapshot]);
    assert.equal(transferredRestore.sequence, transferredSequence);
    assert.deepEqual(await documents.storeSnapshot({
      sessionId, documentId: "workspace-main", transferId,
      update: transferredUpdate, snapshot: transferredSnapshot, expectedSequence: next.sequence
    }), { stored: false, duplicate: true, sequence: transferredSequence });
    await assert.rejects(documents.storeSnapshot({
      sessionId, documentId: "workspace-main", transferId,
      update: Uint8Array.from([99]), snapshot: transferredSnapshot, expectedSequence: next.sequence
    }), /different payload/);
    await assert.rejects(documents.storeSnapshot({
      sessionId, documentId: "workspace-main", transferId: randomUUID(),
      update: transferredUpdate, snapshot: transferredSnapshot, expectedSequence: 0
    }), /replica is stale/);

    const postTransferUpdate = await documents.appendUpdate({
      sessionId, documentId: "workspace-main", updateId: "after-transfer",
      update: Uint8Array.from([30, 31]), expectedSequence: transferredSequence
    });
    assert.ok(postTransferUpdate.sequence > transferredSequence,
      "the journal allocator must remain ahead of a committed snapshot revision");

    await scopedPool.query("DELETE FROM collaboration_sessions WHERE id = $1", [sessionId]);
    assert.deepEqual(await documents.getUpdates({ sessionId, documentId: "workspace-main" }), []);

    const sessions = new PostgresSessionRepository(scopedPool);
    const sharedDocuments = new PostgresDocumentRepository(scopedPool);
    const sharedPresence = new PostgresPresenceRepository(scopedPool);
    const createGateway = async () => {
      const server = createCollaborationServer({
        repository: sessions,
        onParticipantRoleChanged: (event) => sharedPresence.notifyParticipantRoleChange(event)
      });
      const realtime = attachRealtime(server, {
        repository: sessions,
        documentRepository: sharedDocuments,
        presenceRepository: sharedPresence,
        eventRateLimits: { "document.update": 1 }
      });
      await realtime.ready;
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      return {
        server,
        realtime,
        baseUrl: `http://127.0.0.1:${address.port}`,
        wsUrl: `ws://127.0.0.1:${address.port}/v1/realtime`,
        async close() {
          await realtime.close();
          await new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          });
        }
      };
    };
    const gatewayOne = await createGateway();
    let gatewayTwo;
    let ownerSocket;
    let ownerReplicaSocket;
    let guestSocket;
    let e2eSessionId;
    const sourceDocument = createSharedDocument();
    try {
      gatewayTwo = await createGateway();
      const hostResponse = await fetch(`${gatewayOne.baseUrl}/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "PostgreSQL host" })
      });
      assert.equal(hostResponse.status, 201);
      const host = await hostResponse.json();
      e2eSessionId = host.sessionId;
      const legacyAccessToken = host.accessToken;
      const refreshResponse = await fetch(`${gatewayTwo.baseUrl}/v1/credentials/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: host.refreshToken, operationId: randomUUID() })
      });
      assert.equal(refreshResponse.status, 200);
      const refreshedCredentials = await refreshResponse.json();

      const expiredAccessResponse = await fetch(`${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}`, {
        headers: { authorization: `Bearer ${legacyAccessToken}` }
      });
      assert.equal(expiredAccessResponse.status, 401);
      const refreshedAccessResponse = await fetch(`${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}`, {
        headers: { authorization: `Bearer ${refreshedCredentials.accessToken}` }
      });
      assert.equal(refreshedAccessResponse.status, 200);
      host.accessToken = refreshedCredentials.accessToken;
      host.refreshToken = refreshedCredentials.refreshToken;

      ownerSocket = new WebSocket(gatewayOne.wsUrl, {
        headers: { authorization: `Bearer ${host.accessToken}` }
      });
      const ownerSnapshotPromise = new Promise((resolve, reject) => {
        ownerSocket.once("message", (data) => resolve(JSON.parse(data.toString())));
        ownerSocket.once("error", reject);
      });
      await once(ownerSocket, "open");
      assert.equal((await ownerSnapshotPromise).type, "session.snapshot");

      const ownerJoinPromise = new Promise((resolve, reject) => {
        ownerSocket.once("message", (data) => resolve(JSON.parse(data.toString())));
        ownerSocket.once("error", reject);
      });

      const guestResponse = await fetch(`${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "PostgreSQL guest", inviteToken: host.inviteToken })
      });
      assert.equal(guestResponse.status, 201);
      const guest = await guestResponse.json();

      const rotateInvitationResponse = await fetch(
        `${gatewayTwo.baseUrl}/v1/sessions/${host.sessionId}/invitation/rotate`,
        { method: "POST", headers: { authorization: `Bearer ${host.accessToken}` } }
      );
      assert.equal(rotateInvitationResponse.status, 200);
      const rotatedInvitation = await rotateInvitationResponse.json();

      const staleInvitationResponse = await fetch(
        `${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}/join`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Stale invitation", inviteToken: host.inviteToken })
        }
      );
      assert.equal(staleInvitationResponse.status, 404);

      const crossGatewayJoin = await fetch(
        `${gatewayTwo.baseUrl}/v1/sessions/${host.sessionId}/join`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Rotated invitation", inviteToken: rotatedInvitation.inviteToken })
        }
      );
      assert.equal(crossGatewayJoin.status, 201);
      const rotatedGuest = await crossGatewayJoin.json();
      const rotatedGuestLeave = await fetch(
        `${gatewayTwo.baseUrl}/v1/sessions/${host.sessionId}/participants/me`,
        { method: "DELETE", headers: { authorization: `Bearer ${rotatedGuest.accessToken}` } }
      );
      assert.equal(rotatedGuestLeave.status, 200);

      const revokeInvitationResponse = await fetch(
        `${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}/invitation`,
        { method: "DELETE", headers: { authorization: `Bearer ${host.accessToken}` } }
      );
      assert.deepEqual(await revokeInvitationResponse.json(), { revoked: true });

      const revokedCrossGatewayJoin = await fetch(
        `${gatewayTwo.baseUrl}/v1/sessions/${host.sessionId}/join`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Revoked invitation", inviteToken: rotatedInvitation.inviteToken })
        }
      );
      assert.equal(revokedCrossGatewayJoin.status, 404);

      guestSocket = new WebSocket(gatewayTwo.wsUrl, {
        headers: { authorization: `Bearer ${guest.accessToken}` }
      });
      const guestSnapshotPromise = new Promise((resolve, reject) => {
        guestSocket.once("message", (data) => resolve(JSON.parse(data.toString())));
        guestSocket.once("error", reject);
      });
      await once(guestSocket, "open");
      const guestSnapshot = await guestSnapshotPromise;
      assert.equal(guestSnapshot.type, "session.snapshot");
      assert.deepEqual(guestSnapshot.participants.map((item) => item.participantId).sort(), [
        host.participantId, guest.participantId
      ].sort());
      const joinEvent = await ownerJoinPromise;
      assert.equal(joinEvent.type, "session.join");
      assert.equal(joinEvent.payload.participantId, guest.participantId);

      ownerReplicaSocket = new WebSocket(gatewayTwo.wsUrl, {
        headers: { authorization: `Bearer ${host.accessToken}` }
      });
      const ownerReplicaSnapshotPromise = new Promise((resolve, reject) => {
        ownerReplicaSocket.once("message", (data) => resolve(JSON.parse(data.toString())));
        ownerReplicaSocket.once("error", reject);
      });
      await once(ownerReplicaSocket, "open");
      assert.equal((await ownerReplicaSnapshotPromise).type, "session.snapshot");

      const ownerDocumentSync = nextSocketMessage(ownerSocket, "document.sync.response");
      ownerSocket.send(JSON.stringify(createEnvelope({
        type: "document.open", sessionId: host.sessionId, senderId: host.participantId,
        payload: { documentId: "cross-gateway-awareness.ts" }
      })));
      assert.equal((await ownerDocumentSync).type, "document.sync.response");

      const guestDocumentSync = nextSocketMessage(guestSocket, "document.sync.response");
      guestSocket.send(JSON.stringify(createEnvelope({
        type: "document.open", sessionId: host.sessionId, senderId: guest.participantId,
        payload: { documentId: "cross-gateway-awareness.ts" }
      })));
      assert.equal((await guestDocumentSync).type, "document.sync.response");

      const ownerReplicaDocumentSync = nextSocketMessage(ownerReplicaSocket, "document.sync.response");
      ownerReplicaSocket.send(JSON.stringify(createEnvelope({
        type: "document.open", sessionId: host.sessionId, senderId: host.participantId,
        payload: { documentId: "cross-gateway-awareness.ts" }
      })));
      assert.equal((await ownerReplicaDocumentSync).type, "document.sync.response");

      sourceDocument.getText().insert(0, "PostgreSQL cross-gateway edit");
      const remoteDocumentUpdate = nextSocketMessage(ownerReplicaSocket, "document.update");
      const guestDocumentUpdate = nextSocketMessage(guestSocket, "document.update");
      ownerSocket.send(JSON.stringify(createEnvelope({
        type: "document.update", sessionId: host.sessionId, senderId: host.participantId,
        payload: {
          documentId: "cross-gateway-awareness.ts",
          updateBase64: Buffer.from(sourceDocument.encodeState()).toString("base64"),
          clientSequence: 1
        }
      })));
      const forwardedUpdate = await remoteDocumentUpdate;
      assert.ok(Number.isSafeInteger(forwardedUpdate.payload.serverSequence));
      assert.ok(forwardedUpdate.payload.serverSequence >= 1);
      await guestDocumentUpdate;

      sourceDocument.getText().insert(sourceDocument.getText().length, " blocked by shared participant budget");
      const rateLimitResponse = nextSocketMessage(ownerReplicaSocket, "protocol.error");
      ownerReplicaSocket.send(JSON.stringify(createEnvelope({
        type: "document.update", sessionId: host.sessionId, senderId: host.participantId,
        payload: {
          documentId: "cross-gateway-awareness.ts",
          updateBase64: Buffer.from(sourceDocument.encodeState()).toString("base64"),
          clientSequence: 2
        }
      })));
      const rateLimited = await rateLimitResponse;
      assert.equal(rateLimited.payload.code, "RATE_LIMITED");

      const replicaDocument = createSharedDocument();
      try {
        replicaDocument.applyUpdate(new Uint8Array(Buffer.from(forwardedUpdate.payload.updateBase64, "base64")));
        assert.equal(replicaDocument.getText().toString(), "PostgreSQL cross-gateway edit");
      } finally {
        replicaDocument.destroy();
      }

      const awarenessState = {
        cursor: { line: 6, character: 12 },
        selection: { anchorLine: 5, anchorCharacter: 2, activeLine: 6, activeCharacter: 12 }
      };
      const remoteAwareness = nextSocketMessage(guestSocket, "document.awareness");
      ownerSocket.send(JSON.stringify(createEnvelope({
        type: "document.awareness", sessionId: host.sessionId, senderId: host.participantId,
        payload: { documentId: "cross-gateway-awareness.ts", state: awarenessState }
      })));
      const awarenessMessage = await remoteAwareness;
      assert.equal(awarenessMessage.senderId, host.participantId);
      assert.deepEqual(awarenessMessage.payload.state, awarenessState);

      const awarenessRemoval = nextSocketMessage(guestSocket, "document.awareness.remove");
      ownerSocket.send(JSON.stringify(createEnvelope({
        type: "document.close", sessionId: host.sessionId, senderId: host.participantId,
        payload: { documentId: "cross-gateway-awareness.ts" }
      })));
      const removedAwareness = await awarenessRemoval;
      assert.equal(removedAwareness.payload.participantId, host.participantId);

      const ownerRoleEvent = nextSocketMessage(ownerSocket, "permission.changed");
      const guestRoleEvent = nextSocketMessage(guestSocket, "permission.changed");
      const ownerReplicaRoleEvent = nextSocketMessage(ownerReplicaSocket, "permission.changed");
      const roleResponse = await fetch(
        `${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${host.accessToken}`
          },
          body: JSON.stringify({ role: "editor" })
        }
      );
      assert.equal(roleResponse.status, 200);
      const roleResult = await roleResponse.json();
      assert.equal(roleResult.session.participants.find((item) => item.id === guest.participantId).role, "editor");
      for (const event of await Promise.all([ownerRoleEvent, guestRoleEvent, ownerReplicaRoleEvent])) {
        assert.equal(event.payload.participantId, guest.participantId);
        assert.equal(event.payload.role, "editor");
      }

      const ownerDemotionEvent = nextSocketMessage(ownerSocket, "permission.changed");
      const guestDemotionEvent = nextSocketMessage(guestSocket, "permission.changed");
      const ownerReplicaDemotionEvent = nextSocketMessage(ownerReplicaSocket, "permission.changed");
      const demotionResponse = await fetch(
        `${gatewayOne.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${host.accessToken}`
          },
          body: JSON.stringify({ role: "viewer" })
        }
      );
      assert.equal(demotionResponse.status, 200);
      const demotionResult = await demotionResponse.json();
      assert.equal(demotionResult.session.participants.find((item) => item.id === guest.participantId).role, "viewer");
      for (const event of await Promise.all([ownerDemotionEvent, guestDemotionEvent, ownerReplicaDemotionEvent])) {
        assert.equal(event.payload.participantId, guest.participantId);
        assert.equal(event.payload.role, "viewer");
      }

      const readOnlyError = nextSocketMessage(guestSocket, "protocol.error");
      guestSocket.send(JSON.stringify(createEnvelope({
        type: "document.update", sessionId: host.sessionId, senderId: guest.participantId,
        payload: {
          documentId: "cross-gateway-awareness.ts",
          updateBase64: Buffer.from([1, 2, 3]).toString("base64"),
          clientSequence: 1
        }
      })));
      assert.equal((await readOnlyError).payload.code, "READ_ONLY");

      const ownerLeavePromise = new Promise((resolve, reject) => {
        ownerSocket.once("message", (data) => resolve(JSON.parse(data.toString())));
        ownerSocket.once("error", reject);
      });
      guestSocket.close();
      const leaveEvent = await ownerLeavePromise;
      assert.equal(leaveEvent.type, "session.leave");
      assert.equal(leaveEvent.senderId, guest.participantId);
      ownerSocket.close();

      const reuseCreateResponse = await fetch(`${gatewayOne.baseUrl}/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Refresh reuse tester" })
      });
      assert.equal(reuseCreateResponse.status, 201);
      const reuseHost = await reuseCreateResponse.json();
      const firstRefreshResponse = await fetch(`${gatewayTwo.baseUrl}/v1/credentials/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: reuseHost.refreshToken, operationId: randomUUID() })
      });
      assert.equal(firstRefreshResponse.status, 200);
      const rotatedReuseCredentials = await firstRefreshResponse.json();

      const refreshReuseResponse = await fetch(`${gatewayOne.baseUrl}/v1/credentials/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: reuseHost.refreshToken, operationId: randomUUID() })
      });
      assert.equal(refreshReuseResponse.status, 401);
      const revokedFamilyAccess = await fetch(`${gatewayTwo.baseUrl}/v1/sessions/${reuseHost.sessionId}`, {
        headers: { authorization: `Bearer ${rotatedReuseCredentials.accessToken}` }
      });
      assert.equal(revokedFamilyAccess.status, 401);
    } finally {
      sourceDocument.destroy();
      guestSocket?.terminate();
      ownerReplicaSocket?.terminate();
      ownerSocket?.terminate();
      await gatewayTwo?.close();
      await gatewayOne.close();
      if (e2eSessionId) {
        await scopedPool.query("DELETE FROM collaboration_sessions WHERE id = $1", [e2eSessionId]);
      }
    }
  } finally {
    await scopedPool?.end();
    await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await adminPool.end();
  }
});
