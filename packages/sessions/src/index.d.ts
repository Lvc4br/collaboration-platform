import type { ParticipantRole } from "@collaboration-platform/protocol";

export interface SessionParticipant {
  readonly id: string;
  readonly displayName: string;
  readonly role: ParticipantRole;
  readonly joinedAt: string;
}

export interface CollaborationSession {
  readonly id: string;
  readonly status: "active" | "closed";
  readonly createdAt: string;
  readonly closedAt: string | null;
  readonly participants: readonly SessionParticipant[];
}

export function createSession(input: {
  id: string;
  ownerId: string;
  ownerDisplayName: string;
  createdAt?: string;
}): CollaborationSession;

export function joinSession(
  session: CollaborationSession,
  participant: { participantId: string; displayName: string },
  joinedAt?: string
): CollaborationSession;

export function leaveSession(session: CollaborationSession, participantId: string, leftAt?: string): CollaborationSession;

export function changeParticipantRole(
  session: CollaborationSession,
  actorId: string,
  targetId: string,
  role: "editor" | "viewer"
): CollaborationSession;

export function canPerform(
  session: CollaborationSession,
  participantId: string,
  action: "session.read" | "document.read" | "presence.publish" |
    "document.write" | "participant.manage" | "session.close" | string
): boolean;
