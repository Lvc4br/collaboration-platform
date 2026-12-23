import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  PostgresDocumentRepository,
  PostgresOutboxRepository,
  PostgresPresenceRepository,
  runMigrations
} from "../src/index.js";

const databaseUrl = process.env.COLLABORATION_TEST_DATABASE_URL;

test("PostgreSQL outbox migration, atomic writes, concurrent claims, retries and acknowledgement", {
  skip: !databaseUrl,
  timeout: 30_000
}, async () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = "collab_outbox_" + randomUUID().replaceAll("-", "");
  let pool;

  try {
    await adminPool.query("CREATE SCHEMA " + schema);
    pool = new Pool({
      connectionString: databaseUrl,
      max: 6,
      options: "-c search_path=" + schema
    });
    const migrations = await runMigrations(pool);
    assert.ok(migrations.includes("011_event_outbox.sql"));
    assert.ok(migrations.includes("012_event_aggregate_sequences.sql"));
    assert.ok(migrations.includes("014_outbox_dead_letter_audit.sql"));
    assert.ok(migrations.includes("016_outbox_lease_fencing.sql"));
    assert.deepEqual(await runMigrations(pool), []);

    const sessionId = randomUUID();
    await pool.query(
      "INSERT INTO collaboration_sessions (id, status, created_at) VALUES ($1, 'active', NOW())",
      [sessionId]
    );
    const documents = new PostgresDocumentRepository(pool);
    await documents.ensureDocument({ sessionId, documentId: "outbox-document" });

    await pool.query(`
      CREATE FUNCTION reject_outbox_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'outbox insert intentionally rejected';
      END;
      $$;
      CREATE TRIGGER reject_outbox_insert
      BEFORE INSERT ON collaboration_event_outbox
      FOR EACH ROW EXECUTE FUNCTION reject_outbox_insert();
    `);
    await assert.rejects(documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "rollback-update",
      update: Uint8Array.from([1, 2, 3])
    }), /outbox insert intentionally rejected/);
    const rolledBack = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = 'outbox-document') AS updates,
        (SELECT COUNT(*)::int FROM collaboration_document_update_receipts
         WHERE session_id = $1 AND document_id = 'outbox-document') AS receipts,
        (SELECT COUNT(*)::int FROM collaboration_event_outbox
         WHERE aggregate_id IS NOT NULL) AS outbox
    `, [sessionId]);
    assert.equal(rolledBack.rows[0].updates, 0, "document journal write must roll back");
    assert.equal(rolledBack.rows[0].receipts, 0, "idempotency receipt must roll back");
    assert.equal(rolledBack.rows[0].outbox, 0, "outbox write must roll back");
    await pool.query("DROP TRIGGER reject_outbox_insert ON collaboration_event_outbox");
    await pool.query("DROP FUNCTION reject_outbox_insert()");

    const first = await documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "committed-update",
      update: Uint8Array.from([4, 5, 6])
    });
    assert.deepEqual(first, { stored: true, duplicate: false, sequence: 2 });
    const stored = await pool.query(
      "SELECT event_id, event_type, aggregate_id, aggregate_sequence, payload FROM collaboration_event_outbox"
    );
    assert.equal(stored.rows.length, 1);
    assert.match(stored.rows[0].event_id, /^document\.updated:[a-f0-9]{64}$/);
    assert.match(stored.rows[0].aggregate_id, /^document:[a-f0-9]{64}$/);
    assert.equal(stored.rows[0].event_type, "document.updated");
    assert.equal(Number(stored.rows[0].aggregate_sequence), 1);
    assert.deepEqual(stored.rows[0].payload, {
      sessionId, documentId: "outbox-document", updateId: "committed-update", sequence: 2, aggregateSequence: 1
    });

    const outbox = new PostgresOutboxRepository(pool);
    const [claimedA, claimedB] = await Promise.all([
      outbox.claim({ workerId: "gateway-a", limit: 10, leaseMs: 30_000 }),
      outbox.claim({ workerId: "gateway-b", limit: 10, leaseMs: 30_000 })
    ]);
    assert.equal(claimedA.length + claimedB.length, 1,
      "concurrent workers must not claim the same pending row");
    const claimed = claimedA[0] ?? claimedB[0];
    const owner = claimedA.length ? "gateway-a" : "gateway-b";
    const other = owner === "gateway-a" ? "gateway-b" : "gateway-a";
    assert.equal(await outbox.acknowledge({ workerId: other, eventId: claimed.eventId, leaseToken: claimed.leaseToken }), false);
    assert.equal(await outbox.acknowledge({ workerId: owner, eventId: claimed.eventId, leaseToken: claimed.leaseToken }), true);
    assert.equal(await outbox.acknowledge({ workerId: owner, eventId: claimed.eventId, leaseToken: claimed.leaseToken }), false);

    await documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "ordered-update-2",
      update: Uint8Array.from([10, 11, 12])
    });
    await documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "ordered-update-3",
      update: Uint8Array.from([13, 14, 15])
    });
    const orderedFirst = await outbox.claim({ workerId: "gateway-order-a", limit: 10 });
    assert.equal(orderedFirst.length, 1, "only the earliest unpublished event for an aggregate may be claimed");
    assert.equal(orderedFirst[0].sequence, 2);
    const blockedLater = await outbox.claim({ workerId: "gateway-order-b", limit: 10 });
    assert.equal(blockedLater.length, 0, "a second worker must not overtake a leased earlier event");
    assert.equal(await outbox.acknowledge({
      workerId: "gateway-order-a", eventId: orderedFirst[0].eventId, leaseToken: orderedFirst[0].leaseToken
    }), true);
    const orderedSecond = await outbox.claim({ workerId: "gateway-order-b", limit: 10 });
    assert.equal(orderedSecond.length, 1);
    assert.equal(orderedSecond[0].sequence, 3);
    assert.equal(await outbox.acknowledge({
      workerId: "gateway-order-b", eventId: orderedSecond[0].eventId, leaseToken: orderedSecond[0].leaseToken
    }), true);

    await documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "lease-expiry-update",
      update: Uint8Array.from([6, 6, 6])
    });
    const expiredLease = await outbox.claim({
      workerId: "gateway-stale", limit: 10, leaseMs: 30_000
    });
    assert.equal(expiredLease.length, 1);
    await pool.query(
      "UPDATE collaboration_event_outbox SET locked_until = NOW() - INTERVAL '1 second' WHERE event_id = $1",
      [expiredLease[0].eventId]
    );
    assert.equal(await outbox.acknowledge({
      workerId: "gateway-stale", eventId: expiredLease[0].eventId, leaseToken: expiredLease[0].leaseToken
    }), false, "an expired lease must not acknowledge an event");
    const reclaimed = await outbox.claim({
      workerId: "gateway-reclaimed", limit: 10, leaseMs: 30_000
    });
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].eventId, expiredLease[0].eventId);
    assert.equal(await outbox.retry({
      workerId: "gateway-stale", eventId: expiredLease[0].eventId,
      leaseToken: expiredLease[0].leaseToken, delayMs: 10, error: "stale worker"
    }), false, "an expired former owner must not reschedule an event");
    assert.equal(await outbox.acknowledge({
      workerId: "gateway-reclaimed", eventId: reclaimed[0].eventId, leaseToken: reclaimed[0].leaseToken
    }), true);

    await documents.appendUpdate({
      sessionId, documentId: "outbox-document", updateId: "dead-letter-update",
      update: Uint8Array.from([7, 8, 9])
    });
    const retryBatch = await outbox.claim({ workerId: "gateway-retry", limit: 10 });
    assert.equal(retryBatch.length, 1);
    assert.deepEqual(await outbox.retry({
      workerId: "gateway-retry", eventId: retryBatch[0].eventId,
      leaseToken: retryBatch[0].leaseToken, delayMs: 1, error: new Error("temporary failure"), maxAttempts: 2
    }), { scheduled: true, deadLettered: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const deadLetterBatch = await outbox.claim({ workerId: "gateway-dead", limit: 10 });
    assert.equal(deadLetterBatch.length, 1);
    assert.equal(deadLetterBatch[0].attempts, 2);
    assert.deepEqual(await outbox.retry({
      workerId: "gateway-dead", eventId: deadLetterBatch[0].eventId,
      leaseToken: deadLetterBatch[0].leaseToken, delayMs: 100, error: new Error("permanent failure"), maxAttempts: 2
    }), { scheduled: false, deadLettered: true });
    const deadLetter = await pool.query(
      "SELECT dead_lettered_at, last_error FROM collaboration_event_outbox WHERE event_id = $1",
      [deadLetterBatch[0].eventId]
    );
    assert.ok(deadLetter.rows[0].dead_lettered_at);
    assert.equal(deadLetter.rows[0].last_error, "permanent failure");
    await pool.query(`
      CREATE FUNCTION reject_outbox_audit_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'audit insert intentionally rejected';
      END;
      $$;
      CREATE TRIGGER reject_outbox_audit_insert
      BEFORE INSERT ON collaboration_event_outbox_audit
      FOR EACH ROW EXECUTE FUNCTION reject_outbox_audit_insert();
    `);
    await assert.rejects(outbox.replayDeadLetter({
      eventId: deadLetterBatch[0].eventId,
      operatorLabel: "integration-test",
      reason: "Verify replay rolls back if its audit record cannot be written."
    }), /audit insert intentionally rejected/);
    const stillDeadLettered = await pool.query(
      "SELECT dead_lettered_at FROM collaboration_event_outbox WHERE event_id = $1",
      [deadLetterBatch[0].eventId]
    );
    assert.ok(stillDeadLettered.rows[0].dead_lettered_at,
      "failed audit insertion must leave the event dead-lettered");
    await pool.query("DROP TRIGGER reject_outbox_audit_insert ON collaboration_event_outbox_audit");
    await pool.query("DROP FUNCTION reject_outbox_audit_insert()");

    const replayAttempts = await Promise.all([
      outbox.replayDeadLetter({
        eventId: deadLetterBatch[0].eventId,
        operatorLabel: "integration-test-a",
        reason: "Verified test transport recovery; replaying the blocked aggregate head."
      }),
      outbox.replayDeadLetter({
        eventId: deadLetterBatch[0].eventId,
        operatorLabel: "integration-test-b",
        reason: "Concurrent duplicate replay must not create a second audit record."
      })
    ]);
    assert.equal(replayAttempts.filter((result) => result.replayed).length, 1,
      "only one concurrent operator may replay a dead-lettered event");
    assert.equal(replayAttempts.filter((result) => !result.replayed).length, 1);
    const auditRows = await pool.query(
      "SELECT action, operator_label, reason, previous_attempts FROM collaboration_event_outbox_audit WHERE event_id = $1",
      [deadLetterBatch[0].eventId]
    );
    assert.equal(auditRows.rows.length, 1, "concurrent replay must create exactly one audit record");
    assert.equal(auditRows.rows[0].action, "replay");
    assert.equal(auditRows.rows[0].operator_label, "integration-test");
    assert.equal(auditRows.rows[0].previous_attempts, 2);
    const replayedHead = await outbox.claim({ workerId: "gateway-replay", limit: 10 });
    assert.equal(replayedHead.length, 1, "replayed aggregate head becomes eligible again");
    assert.equal(replayedHead[0].eventId, deadLetterBatch[0].eventId);
    assert.equal(replayedHead[0].attempts, 1);
    assert.equal(await outbox.acknowledge({ workerId: "gateway-replay", eventId: replayedHead[0].eventId, leaseToken: replayedHead[0].leaseToken }), true);


    assert.deepEqual(await documents.compactDocument({
      sessionId, documentId: "outbox-document", snapshot: Uint8Array.from([9, 9]),
      throughSequence: 4
    }), { compacted: true, removedUpdates: 3, sequence: 4 });
    const compactedEvent = await pool.query(
      "SELECT event_id, event_type, aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'document.compacted'"
    );
    assert.equal(compactedEvent.rows.length, 1);
    assert.match(compactedEvent.rows[0].event_id, /^document\.compacted:[a-f0-9]{64}$/);
    assert.equal(Number(compactedEvent.rows[0].aggregate_sequence), 6);
    assert.deepEqual(compactedEvent.rows[0].payload, { sessionId, documentId: "outbox-document", sequence: 4, aggregateSequence: 6 });

    assert.deepEqual(await documents.storeSnapshot({
      sessionId, documentId: "outbox-document", transferId: randomUUID(),
      update: Uint8Array.from([3, 3]), snapshot: Uint8Array.from([8, 8, 8]),
      expectedSequence: 6
    }), { stored: true, duplicate: false, sequence: 7 });
    const snapshotEvent = await pool.query(
      "SELECT event_id, event_type, aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'document.snapshot.stored'"
    );
    assert.equal(snapshotEvent.rows.length, 1);
    assert.match(snapshotEvent.rows[0].event_id, /^document\.snapshot\.stored:[a-f0-9]{64}$/);
    assert.equal(Number(snapshotEvent.rows[0].aggregate_sequence), 7);
    const persistedSnapshot = await pool.query(
      "SELECT snapshot_sequence FROM collaboration_documents WHERE session_id = $1 AND document_id = $2",
      [sessionId, "outbox-document"]
    );
    assert.equal(Number(persistedSnapshot.rows[0].snapshot_sequence), 7,
      "snapshot transfer must allocate a fresh global journal revision");
    assert.deepEqual(snapshotEvent.rows[0].payload, { sessionId, documentId: "outbox-document", sequence: 7, aggregateSequence: 7 });
    const competingSnapshots = await Promise.allSettled([
      documents.storeSnapshot({
        sessionId, documentId: "outbox-document", transferId: randomUUID(),
        update: Uint8Array.from([4, 4]), snapshot: Uint8Array.from([7, 7, 7]),
        expectedSequence: 7
      }),
      documents.storeSnapshot({
        sessionId, documentId: "outbox-document", transferId: randomUUID(),
        update: Uint8Array.from([5, 5]), snapshot: Uint8Array.from([6, 6, 6]),
        expectedSequence: 7
      })
    ]);
    assert.equal(competingSnapshots.filter((result) => result.status === "fulfilled" && result.value.stored).length, 1,
      "only one concurrent snapshot may commit against the same document revision");
    assert.equal(competingSnapshots.filter((result) => result.status === "rejected" &&
      /replica is stale/.test(result.reason?.message ?? "")).length, 1,
    "the competing snapshot must be rejected after the first advances the revision");
    const afterRace = await pool.query(
      "SELECT snapshot_sequence FROM collaboration_documents WHERE session_id = $1 AND document_id = $2",
      [sessionId, "outbox-document"]
    );
    assert.equal(Number(afterRace.rows[0].snapshot_sequence), 8,
      "the winning concurrent snapshot must advance the durable revision exactly once");


    const participantId = randomUUID();
    const gatewayId = randomUUID();
    const connectionId = randomUUID();
    await pool.query(
      `INSERT INTO session_participants (session_id, id, display_name, role, joined_at)
       VALUES ($1, $2, 'Outbox Participant', 'editor', NOW())`,
      [sessionId, participantId]
    );
    const presence = new PostgresPresenceRepository(pool);
    assert.deepEqual(await presence.joinPresence({
      gatewayId, connectionId, sessionId, participantId,
      displayName: "Outbox Participant", role: "editor"
    }), { joined: true, connectionId });
    const joined = await pool.query(
      "SELECT event_type, aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'presence.changed' ORDER BY outbox_id"
    );
    assert.equal(joined.rows.length, 1);
    assert.equal(Number(joined.rows[0].aggregate_sequence), 1);
    assert.deepEqual(joined.rows[0].payload, {
      sessionId, participantId, connectionId, change: "joined"
    });

    assert.deepEqual(await presence.leavePresence({ gatewayId, connectionId }), {
      removed: true, sessionId, participantId
    });
    const lifecycle = await pool.query(
      "SELECT aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'presence.changed' ORDER BY outbox_id"
    );
    assert.equal(lifecycle.rows.length, 2);
    assert.deepEqual(lifecycle.rows.map((row) => Number(row.aggregate_sequence)), [1, 2]);
    assert.deepEqual(lifecycle.rows[1].payload, {
      sessionId, participantId, connectionId, change: "left"
    });

    const expiringConnection = randomUUID();
    await presence.joinPresence({
      gatewayId, connectionId: expiringConnection, sessionId, participantId,
      displayName: "Outbox Participant", role: "editor"
    });
    await pool.query(
      "UPDATE collaboration_presence_leases SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE gateway_id = $1 AND connection_id = $2",
      [gatewayId, expiringConnection]
    );
    assert.equal(await presence.expireLeases(), 1);
    const expiredEvent = await pool.query(
      "SELECT aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'presence.changed' ORDER BY outbox_id"
    );
    assert.equal(Number(expiredEvent.rows[3].aggregate_sequence), 4);
    assert.equal(expiredEvent.rows[3].payload.change, "expired");

    const gatewayConnection = randomUUID();
    await presence.joinPresence({
      gatewayId, connectionId: gatewayConnection, sessionId, participantId,
      displayName: "Outbox Participant", role: "editor"
    });
    assert.equal(await presence.removeGateway({ gatewayId }), 1);
    const removedEvent = await pool.query(
      "SELECT aggregate_sequence, payload FROM collaboration_event_outbox WHERE event_type = 'presence.changed' ORDER BY outbox_id"
    );
    assert.equal(removedEvent.rows.length, 6);
    assert.equal(Number(removedEvent.rows[5].aggregate_sequence), 6);
    assert.equal(removedEvent.rows[5].payload.change, "gateway_removed");
    
    // Aggregate identity must include the session, not only the document ID.
    const secondSessionId = randomUUID();
    await pool.query(
      "INSERT INTO collaboration_sessions (id, status, created_at) VALUES ($1, 'active', NOW())",
      [secondSessionId]
    );
    await documents.ensureDocument({ sessionId: secondSessionId, documentId: "outbox-document" });
    await documents.appendUpdate({
      sessionId: secondSessionId, documentId: "outbox-document",
      updateId: "same-document-id-different-session", update: Uint8Array.from([2, 4, 6])
    });
    const scopedAggregates = await pool.query(
      `SELECT aggregate_id, aggregate_sequence, payload
       FROM collaboration_event_outbox
       WHERE event_type = 'document.updated'
         AND payload->>'documentId' = 'outbox-document'
       ORDER BY created_at, outbox_id`
    );
    const firstSessionEvent = scopedAggregates.rows.find((row) => row.payload.sessionId === sessionId);
    const secondSessionEvent = scopedAggregates.rows.find((row) => row.payload.sessionId === secondSessionId);
    assert.ok(firstSessionEvent);
    assert.ok(secondSessionEvent);
    assert.notEqual(firstSessionEvent.aggregate_id, secondSessionEvent.aggregate_id,
      "same document IDs in different sessions must have distinct outbox aggregates");
    assert.equal(Number(firstSessionEvent.aggregate_sequence), 1);
    assert.equal(Number(secondSessionEvent.aggregate_sequence), 1,
      "aggregate sequencing must be independent between sessions");
    assert.equal(secondSessionEvent.payload.sessionId, secondSessionId);

  } finally {
    await pool?.end();
    await adminPool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await adminPool.end();
  }
});
