import type { CollaborationSession } from "../../sessions/src/index.js";

export interface SessionRepository {
  createSession(input: {
    session: CollaborationSession;
    accessTokenHash: string;
    inviteTokenHash: string;
  }): Promise<void>;
  getAccessIdentity(accessTokenHash: string): Promise<{
    sessionId: string;
    participantId: string;
  } | null>;
  getSession(sessionId: string): Promise<CollaborationSession | null>;
  joinSession(input: {
    sessionId: string;
    inviteTokenHash: string;
    participant: { id: string; displayName: string; joinedAt: string };
    accessTokenHash: string;
  }): Promise<CollaborationSession | null>;
  changeParticipantRole(input: {
    sessionId: string;
    actorId: string;
    targetId: string;
    role: "editor" | "viewer";
  }): Promise<CollaborationSession | null>;
  leaveSession(input: {
    sessionId: string;
    participantId: string;
    accessTokenHash: string;
  }): Promise<"active" | "closed" | null>;
}

export class InMemorySessionRepository implements SessionRepository {
  constructor(options?: {
    now?: () => number;
    operationCoordinator?: SessionOperationCoordinator;
  });
}
export class SessionOperationCoordinator {
  run<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T>;
}

export class PostgresSessionRepository implements SessionRepository {
  constructor(pool: { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<unknown> });
}

export type { DocumentRepository, DocumentUpdateRecord } from "./document-repository.d.ts";
export { InMemoryDocumentRepository, PostgresDocumentRepository } from "./document-repository.js";

export interface PresenceLeaseInput {
  gatewayId: string;
  connectionId: string;
  sessionId: string;
  participantId: string;
  displayName: string;
  role: "owner" | "editor" | "viewer";
  leaseMs?: number;
  maxConnectionsPerSession?: number;
  maxTotalConnections?: number;
}

export type RealtimeRateLimitEventType =
  | "presence.update"
  | "document.open"
  | "document.sync.request"
  | "document.update"
  | "document.awareness"
  | "document.close"
  | "document.transfer.start"
  | "document.transfer.chunk"
  | "document.transfer.control";

export interface PresenceActivityCursor {
  documentUri: string;
  line: number;
  character: number;
}

export interface PresenceActivityInput {
  gatewayId: string;
  connectionId: string;
  sessionId: string;
  participantId: string;
  state: "active" | "idle" | "focused";
  cursor?: PresenceActivityCursor | null;
}

export interface ActivePresenceParticipant {
  participantId: string;
  displayName: string;
  role: "owner" | "editor" | "viewer";
  connections: number;
  state: "active" | "idle" | "focused";
  cursor?: PresenceActivityCursor;
}

export interface DocumentAwarenessLeaseInput {
  gatewayId: string;
  connectionId: string;
  sessionId: string;
  participantId: string;
  documentId: string;
  state: Record<string, unknown>;
}

export interface ActiveDocumentAwareness {
  participantId: string;
  state: Record<string, unknown>;
  updatedAt: Date | number;
}

export type PresenceEvent =
  | { sessionId: string; participantId: string }
  | { type: "permission.changed"; sessionId: string; participantId: string }
  | { type: "awareness"; sessionId: string; documentId: string; participantId: string; gatewayId: string };

export class PresenceCapacityError extends Error {
  readonly code: "PRESENCE_CAPACITY_REACHED";
  readonly scope: "session" | "global";
}

export interface PresenceRepository {
  joinPresence(input: PresenceLeaseInput): Promise<{ joined: true; connectionId: string }>;
  leavePresence(input: { gatewayId: string; connectionId: string }): Promise<{ removed: boolean; sessionId?: string; participantId?: string }>;
  heartbeat(input: { gatewayId: string; connectionIds: string[]; leaseMs?: number }): Promise<string[]>;
  setActivity(input: PresenceActivityInput): Promise<boolean>;
  consumeRateLimit(input: {
    sessionId: string;
    participantId: string;
    eventType: RealtimeRateLimitEventType;
    limit: number;
  }): Promise<boolean>;
  pruneRateLimitBuckets(input?: { limit?: number }): Promise<number>;
  listActive(input: { sessionId: string }): Promise<ActivePresenceParticipant[]>;
  setAwareness(input: DocumentAwarenessLeaseInput): Promise<boolean>;
  removeAwareness(input: { gatewayId: string; connectionId: string; documentId: string }): Promise<boolean>;
  listAwareness(input: { sessionId: string; documentId: string }): Promise<ActiveDocumentAwareness[]>;
  notifyParticipantRoleChange(input: { sessionId: string; participantId: string; role: "editor" | "viewer" }): Promise<boolean>;
  expireLeases(input?: { limit?: number }): Promise<number>;
  removeGateway(input: { gatewayId: string }): Promise<number>;
  subscribe?(
    listener: (event: PresenceEvent) => void | Promise<void>,
    options?: {
      onDisconnect?: (error?: Error) => void | Promise<void>;
      onReconnect?: () => void | Promise<void>;
      reconnectDelayMs?: number;
      maxReconnectDelayMs?: number;
    }
  ): Promise<() => Promise<void>>;
}

export class InMemoryPresenceRepository implements PresenceRepository {}
export class PostgresPresenceRepository implements PresenceRepository {
  constructor(pool: { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<unknown> }, options?: { outboxEnabled?: boolean });
}

export function runMigrations(
  pool: { connect(): Promise<unknown> },
  options?: { directory?: string }
): Promise<string[]>;

export interface CollaborationEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  eventId: string;
  type: string;
  aggregateId: string;
  sequence: number;
  payload: TPayload;
}

export interface EventTransport {
  publish(event: CollaborationEvent): Promise<{
    accepted: true;
    deliveredTo: number;
    eventId: string;
    streamId?: string;
  }>;
  captureCursor?(): Promise<string>;
  subscribe(input: {
    consumerId: string;
    onEvent: (event: CollaborationEvent) => void | Promise<void>;
    cursor?: string;
    onError?: (error: Error) => void | Promise<void>;
    onReady?: () => void | Promise<void>;
    onGap?: (input: {
      cursor: string;
      oldestId: string;
      captureCursor: () => Promise<string>;
    }) => Promise<string>;
  }): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function createInMemoryEventTransport(): EventTransport;

export interface OutboxEvent extends CollaborationEvent {
  outboxId: number;
  attempts: number;
}

export class PostgresOutboxRepository {
  constructor(pool: { query(text: string, values?: unknown[]): Promise<unknown> });
  claim(input: { workerId: string; limit?: number; leaseMs?: number }): Promise<OutboxEvent[]>;
  acknowledge(input: { workerId: string; eventId: string }): Promise<boolean>;
  retry(input: {
    workerId: string;
    eventId: string;
    delayMs: number;
    error: unknown;
    maxAttempts?: number;
  }): Promise<{ scheduled: boolean; deadLettered: boolean } | false>;
}

export function dispatchOutboxBatch(input: {
  repository: PostgresOutboxRepository;
  transport: EventTransport;
  workerId: string;
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
}): Promise<{
  claimed: number;
  published: number;
  retried: number;
  deadLettered: number;
  leaseLost: number;
}>;

export function createUpstashStreamsTransport(input: {
  url: string;
  token: string;
  streamKey?: string;
  maxLength?: number;
  batchSize?: number;
  pollIntervalMs?: number;
  gapCheckIntervalMs?: number;
  pubSubEnabled?: boolean;
  wakeupChannel?: string;
  fetchImpl?: typeof fetch;
}): EventTransport & { captureCursor(): Promise<string> };
