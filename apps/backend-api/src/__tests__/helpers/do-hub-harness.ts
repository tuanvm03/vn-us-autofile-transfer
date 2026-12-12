import type { WsServerMessage } from '@autofile/shared';
import { TransferHubDO } from '../../do/TransferHubDO.js';
import type { Env } from '../../types.js';

/**
 * Lightweight in-memory WebSocket & DurableObjectState harness for testing `TransferHubDO`
 * directly inside Node.js / Vitest without mocking out TransferHubDO business logic.
 */
export class MockLinkedWebSocket {
  public peer!: MockLinkedWebSocket;
  public readyState = 1;
  public closedCode: number | null = null;
  public closedReason: string | null = null;
  public readonly receivedMessages: WsServerMessage[] = [];
  private attachment: unknown = null;

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 1) {
      throw new Error('WebSocket is already closed');
    }
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    if (this.peer) {
      try {
        this.peer.receivedMessages.push(JSON.parse(text) as WsServerMessage);
      } catch {
        // Ignore non-JSON frames
      }
    }
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.closedCode = code;
    this.closedReason = reason;
    if (this.peer && this.peer.readyState === 1) {
      this.peer.readyState = 3;
      this.peer.closedCode = code;
      this.peer.closedReason = reason;
    }
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return this.attachment ? structuredClone(this.attachment) : null;
  }
}

export interface TestHubHarness {
  namespace: DurableObjectNamespace;
  hubInstance: TransferHubDO;
  getServerSocketForClient(clientWs: MockLinkedWebSocket): MockLinkedWebSocket;
  triggerAlarm(): Promise<void>;
  getScheduledAlarm(): number | null;
}

let responsePatched = false;

/**
 * Patches Node/Undici global `Response` in test environment so Cloudflare's
 * `new Response(null, { status: 101, webSocket })` succeeds identically to `workerd`.
 */
function ensureCloudflare101ResponseSupport(): void {
  if (responsePatched) {
    return;
  }
  const NativeResponse = globalThis.Response;
  class CloudflareCompatResponse extends NativeResponse {
    public readonly webSocket?: WebSocket;
    private readonly overrideStatus?: number;

    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket }) {
      if (init && init.status === 101) {
        const { status: _ignored, webSocket, ...rest } = init;
        super(null, { ...rest, status: 200 });
        this.overrideStatus = 101;
        this.webSocket = webSocket;
      } else {
        super(body, init);
      }
    }

    override get status(): number {
      return this.overrideStatus ?? super.status;
    }
  }

  globalThis.Response = CloudflareCompatResponse as unknown as typeof Response;

  (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = class {
    0: MockLinkedWebSocket;
    1: MockLinkedWebSocket;
    constructor() {
      const client = new MockLinkedWebSocket();
      const server = new MockLinkedWebSocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
    }
  };

  responsePatched = true;
}

export function createTestTransferHubNamespace(getEnv: () => Env): TestHubHarness {
  ensureCloudflare101ResponseSupport();

  const acceptedSockets = new Map<MockLinkedWebSocket, string[]>();
  let scheduledAlarmMs: number | null = null;

  const mockState = {
    acceptWebSocket(ws: WebSocket, tags?: string[]) {
      acceptedSockets.set(ws as unknown as MockLinkedWebSocket, tags ?? []);
    },
    getWebSockets(tag?: string): WebSocket[] {
      const active: WebSocket[] = [];
      for (const [sock, tags] of acceptedSockets.entries()) {
        if (sock.readyState === 1) {
          if (!tag || tags.includes(tag)) {
            active.push(sock as unknown as WebSocket);
          }
        } else {
          acceptedSockets.delete(sock);
        }
      }
      return active;
    },
    storage: {
      async getAlarm(): Promise<number | null> {
        return scheduledAlarmMs;
      },
      async setAlarm(scheduledTime: number | Date): Promise<void> {
        scheduledAlarmMs =
          typeof scheduledTime === 'number' ? scheduledTime : scheduledTime.getTime();
      },
    },
  } as unknown as DurableObjectState;

  let hubInstance: TransferHubDO | null = null;
  const ensureInstance = (): TransferHubDO => {
    if (!hubInstance) {
      hubInstance = new TransferHubDO(mockState, getEnv());
    }
    return hubInstance;
  };

  const namespace = {
    idFromName(name: string): DurableObjectId {
      return { toString: () => name, equals: () => true, name } as unknown as DurableObjectId;
    },
    get(_id: DurableObjectId): DurableObjectStub {
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const req = input instanceof Request ? input : new Request(input, init);
          return ensureInstance().fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  return {
    namespace,
    get hubInstance(): TransferHubDO {
      return ensureInstance();
    },
    getServerSocketForClient(clientWs: MockLinkedWebSocket): MockLinkedWebSocket {
      return clientWs.peer;
    },
    async triggerAlarm(): Promise<void> {
      await ensureInstance().alarm();
    },
    getScheduledAlarm(): number | null {
      return scheduledAlarmMs;
    },
  };
}
