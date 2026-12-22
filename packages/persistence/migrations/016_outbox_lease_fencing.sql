ALTER TABLE collaboration_event_outbox
  ADD COLUMN lease_token UUID;

-- Existing in-flight leases are safely reclaimable after deployment. New
-- claims receive a fresh fencing token and stale workers cannot finalize them.
