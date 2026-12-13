export type ParticipantRole = "owner" | "editor" | "viewer";
export type PresenceState = "active" | "idle" | "focused";
export type TerminalAction = "start" | "input" | "resize" | "readOutput" | "terminate";
export type TransferId = string;
export type DocumentId = string;

export interface ProtocolEnvelope<TType extends string = string, TPayload = unknown> {
  readonly protocolVersion: 1;
  readonly messageId: string;
  readonly sessionId: string;
  readonly senderId: string;
  readonly sentAt: string;
  readonly type: TType;
  readonly payload: TPayload;
}

export interface RealtimeSessionSnapshot {
  readonly type: "session.snapshot";
  readonly protocolVersion: 1;
  readonly sessionId: string;
  readonly participantId: string;
  readonly participants: Array<{
    participantId: string;
    displayName: string;
    role: ParticipantRole;
    state: PresenceState;
    connections?: number;
    cursor?: { documentUri: string; line: number; character: number };
  }>;
}

export type RealtimeServerMessage = CollaborationMessage | RealtimeSessionSnapshot;

export interface DocumentReference {
  documentId: DocumentId;
}

export interface DocumentTransferStart extends DocumentReference {
  transferId: TransferId;
  totalBytes: number;
  chunkSize: number;
  sha256: string;
  syncStateVectorBase64?: string;
}

export interface DocumentTransferChunk extends DocumentReference {
  transferId: TransferId;
  chunkIndex: number;
  dataBase64: string;
}

export interface DocumentTransferReference extends DocumentReference {
  transferId: TransferId;
}

export type ProtocolErrorPayload = {
  code: string;
  message: string;
} & (
  | { transferId: TransferId; operationId?: never }
  | { operationId: TransferId; transferId?: never }
  | { transferId?: never; operationId?: never }
);

export interface TerminalReference {
  terminalId: string;
}

export type CollaborationMessage =
  | ProtocolEnvelope<"session.join", { participantId: string; displayName: string }>
  | ProtocolEnvelope<"session.leave", { reason?: string }>
  | ProtocolEnvelope<"session.closed", { reason: string }>
  | ProtocolEnvelope<"presence.update", {
      state: PresenceState;
      cursor?: { documentUri: string; line: number; character: number };
    }>
  | ProtocolEnvelope<"document.open", DocumentReference & { path?: string }>
  | ProtocolEnvelope<"document.sync.request", DocumentReference & { stateVectorBase64: string }>
  | ProtocolEnvelope<"document.sync.response", DocumentReference & {
      stateVectorBase64: string;
      updateBase64: string;
    }>
  | ProtocolEnvelope<"document.update", DocumentReference & {
      updateBase64: string;
      operationId?: string;
    } & (
      | { clientSequence: number; serverSequence?: never }
      | { clientSequence?: never; serverSequence: number }
    )>
  | ProtocolEnvelope<"document.update.ack", DocumentReference & {
      operationId: string;
      serverSequence: number;
    }>
  | ProtocolEnvelope<"document.update.rejected", DocumentReference & {
      operationId: string;
      code: string;
      message: string;
    }>
  | ProtocolEnvelope<"document.awareness", DocumentReference & {
      state: {
        cursor?: { line: number; character: number };
        selection?: {
          anchorLine: number;
          anchorCharacter: number;
          activeLine: number;
          activeCharacter: number;
        };
        relative?: { cursor: string; anchor: string; active: string };
      };
    }>
  | ProtocolEnvelope<"document.awareness.remove", DocumentReference & { participantId: string }>
  | ProtocolEnvelope<"document.close", DocumentReference>
  | ProtocolEnvelope<"document.transfer.start", DocumentTransferStart>
  | ProtocolEnvelope<"document.transfer.chunk", DocumentTransferChunk>
  | ProtocolEnvelope<"document.transfer.complete" | "document.transfer.abort" | "document.transfer.ack", DocumentTransferReference>
  | ProtocolEnvelope<"permission.changed", {
      participantId: string;
      role: "editor" | "viewer";
    }>
  | ProtocolEnvelope<"terminal.request", {
      requestId: string;
      requestedActions: TerminalAction[];
      requestedTtlMs: number;
    }>
  | ProtocolEnvelope<"terminal.grant", TerminalReference & {
      requestId: string;
      grantId: string;
      recipientParticipantId: string;
      actions: TerminalAction[];
      expiresAt: string;
    }>
  | ProtocolEnvelope<"terminal.deny", {
      requestId: string;
      recipientParticipantId: string;
      reasonCode: "host-denied" | "request-expired" | "not-available";
    }>
  | ProtocolEnvelope<"terminal.input", TerminalReference & {
      grantId: string;
      dataBase64: string;
    }>
  | ProtocolEnvelope<"terminal.output", TerminalReference & {
      recipientParticipantId: string;
      sequence: number;
      dataBase64: string;
    }>
  | ProtocolEnvelope<"terminal.resize", TerminalReference & {
      grantId: string;
      cols: number;
      rows: number;
    }>
  | ProtocolEnvelope<"terminal.close", TerminalReference & {
      grantId?: string;
      recipientParticipantId?: string;
      reasonCode: "host-closed" | "participant-closed" | "session-ended" | "revoked";
    }>
  | ProtocolEnvelope<"terminal.exit", TerminalReference & {
      recipientParticipantId: string;
    } & (
      | { exitCode: number; signal?: string }
      | { exitCode?: number; signal: string }
    )>
  | ProtocolEnvelope<"protocol.error", ProtocolErrorPayload>;

export const PROTOCOL_VERSION: 1;
export const MESSAGE_TYPES: readonly string[];
export const MAX_DOCUMENT_TRANSFER_BYTES: 16777216;
export const MAX_DOCUMENT_TRANSFER_CHUNK_BYTES: 49152;

export function validateEnvelope(value: unknown): {
  valid: boolean;
  errors: string[];
};

type EnvelopeInput<T> = T extends ProtocolEnvelope<infer TType, infer TPayload>
  ? Omit<ProtocolEnvelope<TType, TPayload>, "protocolVersion" | "messageId" | "sentAt"> & {
      messageId?: string;
      sentAt?: string;
    }
  : never;

export type CreateEnvelopeInput = EnvelopeInput<CollaborationMessage>;

export function createEnvelope(input: CreateEnvelopeInput): CollaborationMessage;
