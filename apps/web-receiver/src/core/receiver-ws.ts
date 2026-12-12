import {
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  WS_PING_INTERVAL_MS,
  type WsClientMessage,
  type WsServerMessage,
} from '@autofile/shared';

export interface ReceiverWsClientOptions {
  getWsUrl: () => string | null;
  onMessage: (event: WsServerMessage) => void;
  onConnectionChange: (connected: boolean) => void;
  webSocketFactory?: (url: string) => WebSocket;
}

/**
 * UI-independent WebSocket client using standard W3C `WebSocket`
 * (compatible with Chrome Browser, Node 22+, and Electron `ReceiverPortable.exe`).
 */
export class ReceiverRealtimeWsClient {
  private readonly opts: ReceiverWsClientOptions;
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = true;

  constructor(opts: ReceiverWsClientOptions) {
    this.opts = opts;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close(1000, 'Receiver shutting down');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.opts.onConnectionChange(false);
  }

  send(msg: WsClientMessage): void {
    if (this.ws && this.ws.readyState === 1) {
      try {
        this.ws.send(JSON.stringify(msg));
      } catch {
        // Ignore send race during disconnect
      }
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    this.clearTimers();
    const url = this.opts.getWsUrl();
    if (!url) {
      this.opts.onConnectionChange(false);
      return;
    }

    try {
      const factory =
        this.opts.webSocketFactory ?? ((u: string) => new WebSocket(u));
      const socket = factory(url);
      this.ws = socket;

      socket.onopen = () => {
        this.reconnectAttempt = 0;
        this.opts.onConnectionChange(true);
        this.startHeartbeat();
      };

      socket.onmessage = (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') {
          return;
        }
        try {
          const parsed = JSON.parse(ev.data) as WsServerMessage;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            this.opts.onMessage(parsed);
          }
        } catch {
          // Ignore invalid JSON frame
        }
      };

      socket.onclose = () => {
        this.opts.onConnectionChange(false);
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        // Handled by subsequent onclose
      };
    } catch {
      this.opts.onConnectionChange(false);
      this.scheduleReconnect();
    }
  }

  private startHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      this.send({
        type: 'PING',
        sentAt: new Date().toISOString(),
      });
    }, WS_PING_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    this.reconnectAttempt++;
    const delay = Math.min(
      RETRY_MAX_DELAY_MS,
      RETRY_BASE_DELAY_MS * Math.pow(2, Math.min(5, this.reconnectAttempt - 1)),
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
