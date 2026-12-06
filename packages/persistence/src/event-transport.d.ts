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
  }>;
  subscribe(input: {
    consumerId: string;
    onEvent: (event: CollaborationEvent) => void | Promise<void>;
  }): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export declare function createInMemoryEventTransport(): EventTransport;
