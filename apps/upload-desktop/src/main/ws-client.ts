import {
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  WS_PING_INTERVAL_MS,
  type WsServerMessage,
} from '@autofile/shared';
import WebSocket from 'ws';

export interface ControlPlaneWsClientOptions {
  getWsUrl: () => string | null;
  onMessage: (event: WsServerMessage) => void;
  onConnectionChange: (connected: boolean) => void;
}

export class ControlPlaneWsClient {
  private readonly opts: ControlPlaneWsClientOptions;
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private stopped = true;

  constructor(opts: ControlPlaneWsClientOptions) {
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
        this.ws.removeAllListeners();
        this.ws.close(1000, 'Client shutting down');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.opts.onConnectionChange(false);
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    this.clearTimers();
    const wsUrl = this.opts.getWsUrl();
    if (!wsUrl) {
      this.opts.onConnectionChange(false);
      return;
    }

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.on('open', () => {
        this.reconnectAttempt = 0;
        this.opts.onConnectionChange(true);
        this.startPingHeartbeat();
      });

      socket.on('message', (data) => {
        try {
          const text = typeof data === 'string' ? data : data.toString('utf8');
          const parsed = JSON.parse(text) as WsServerMessage;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            this.opts.onMessage(parsed);
          }
        } catch {
          // Ignore malformed frame
        }
      });

      socket.on('close', () => {
        this.opts.onConnectionChange(false);
        this.scheduleReconnect();
      });

      socket.on('error', () => {
        // Error is followed by 'close' event in `ws`
      });
    } catch {
      this.opts.onConnectionChange(false);
      this.scheduleReconnect();
    }
  }

  private startPingHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'PING',
            sentAt: new Date().toISOString(),
          }),
        );
      }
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
