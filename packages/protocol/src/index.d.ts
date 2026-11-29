export type ParticipantRole = "owner" | "editor" | "viewer";
export type PresenceState = "active" | "idle" | "focused";

export interface ProtocolEnvelope<TType extends string = string, TPayload = unknown> {
  readonly protocolVersion: 1;
  readonly messageId: string;
  readonly sessionId: string;
  readonly senderId: string;
  readonly sentAt: string;
  readonly type: TType;
  readonly payload: TPayload;
}

export type CollaborationMessage =
  | ProtocolEnvelope<"session.join", { participantId: string; displayName: string }>
  | ProtocolEnvelope<"session.leave", { reason?: string }>
  | ProtocolEnvelope<"session.closed", { reason: string }>
  | ProtocolEnvelope<"presence.update", {
      state: PresenceState;
      cursor?: { documentUri: string; line: number; character: number };
    }>
  | ProtocolEnvelope<"document.update", {
      documentUri: string;
      updateBase64: string;
      clientSequence: number;
    }>
  | ProtocolEnvelope<"permission.changed", {
      participantId: string;
      role: "editor" | "viewer";
    }>
  | ProtocolEnvelope<"protocol.error", { code: string; message: string }>;

export const PROTOCOL_VERSION: 1;
export const MESSAGE_TYPES: readonly string[];

export function validateEnvelope(value: unknown): {
  valid: boolean;
  errors: string[];
};

export function createEnvelope<T extends CollaborationMessage>(
  input: Omit<T, "protocolVersion"> & {
    messageId?: string;
    sentAt?: string;
  }
): T;
