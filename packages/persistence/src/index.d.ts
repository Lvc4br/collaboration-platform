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

export class InMemorySessionRepository implements SessionRepository {}
export class PostgresSessionRepository implements SessionRepository {
  constructor(pool: { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<unknown> });
}

export type { DocumentRepository, DocumentUpdateRecord } from "./document-repository.d.ts";
export { InMemoryDocumentRepository, PostgresDocumentRepository } from "./document-repository.js";

export function runMigrations(
  pool: { connect(): Promise<unknown> },
  options?: { directory?: string }
): Promise<string[]>;
