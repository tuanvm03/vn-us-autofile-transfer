/**
 * Prevents Chrome on the US Remote Windows PC from throttling background timers,
 * WebSocket heartbeats, or R2 streams when the tab is unfocused or RDP/UltraViewer disconnects:
 * 1. Screen Wake Lock API (`navigator.wakeLock.request('screen')`) with visibilitychange auto-reacquire.
 * 2. Silent Web Audio loop (`AudioContext` + silent PCM buffer) activated on user click gesture.
 */
export class ChromeTabKeepAliveManager {
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private audioCtx: AudioContext | null = null;
  private silentSource: AudioBufferSourceNode | null = null;
  private enabled = false;
  private onStatusChange?: (status: {
    wakeLockActive: boolean;
    audioKeepAliveActive: boolean;
  }) => void;

  constructor(
    onStatusChange?: (status: {
      wakeLockActive: boolean;
      audioKeepAliveActive: boolean;
    }) => void,
  ) {
    this.onStatusChange = onStatusChange;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  /**
   * Call inside a user click gesture (e.g. when granting/restoring `D:\Shop` write permission).
   */
  async activateFromUserGesture(): Promise<void> {
    this.enabled = true;
    await Promise.all([this.acquireWakeLock(), this.startSilentAudioLoop()]);
    this.emitStatus();
  }

  async deactivate(): Promise<void> {
    this.enabled = false;
    if (this.wakeLockSentinel) {
      await this.wakeLockSentinel.release().catch(() => undefined);
      this.wakeLockSentinel = null;
    }
    if (this.silentSource) {
      try {
        this.silentSource.stop();
        this.silentSource.disconnect();
      } catch {
        // Ignore
      }
      this.silentSource = null;
    }
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.emitStatus();
  }

  destroy(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    void this.deactivate();
  }

  getStatus(): { wakeLockActive: boolean; audioKeepAliveActive: boolean } {
    return {
      wakeLockActive: Boolean(this.wakeLockSentinel && !this.wakeLockSentinel.released),
      audioKeepAliveActive: Boolean(this.audioCtx && this.audioCtx.state === 'running'),
    };
  }

  private readonly handleVisibilityChange = () => {
    if (this.enabled && document.visibilityState === 'visible') {
      void this.acquireWakeLock().then(() => this.emitStatus());
    }
  };

  private async acquireWakeLock(): Promise<void> {
    if (
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      !navigator.wakeLock
    ) {
      return;
    }
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      this.wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        this.emitStatus();
      });
    } catch {
      // Wake lock can fail if tab is currently hidden; visibilitychange will re-acquire
    }
  }

  private async startSilentAudioLoop(): Promise<void> {
    if (typeof window === 'undefined') {
      return;
    }
    const AudioContextCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;

    if (!AudioContextCtor) {
      return;
    }

    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContextCtor();
      }
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      if (!this.silentSource) {
        // 1-second silent mono buffer looped infinitely at near-zero gain
        const buffer = this.audioCtx.createBuffer(
          1,
          this.audioCtx.sampleRate,
          this.audioCtx.sampleRate,
        );
        const channel = buffer.getChannelData(0);
        // Tiny sub-audible DC offset prevents Chromium silent-stream optimization from suspending AudioContext
        channel[0] = 0.00001;

        const source = this.audioCtx.createBufferSource();
        source.buffer = buffer;
        source.loop = true;

        const gain = this.audioCtx.createGain();
        gain.gain.value = 0.0001;

        source.connect(gain);
        gain.connect(this.audioCtx.destination);
        source.start(0);
        this.silentSource = source;
      }
    } catch {
      // Non-fatal if Remote Desktop session has virtual audio disabled
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}
