import React, { useEffect, useRef, useState } from 'react';
import {
  clearSavedDirectoryHandle,
  isFileSystemAccessSupported,
  loadSavedDirectoryHandle,
  pickAndPersistTargetDirectory,
  queryHandleWriteAccess,
  restoreSavedDirectoryWritePermission,
  type DirectoryAccessStatus,
} from './browser/directory-handle-store.js';
import { ChromeTabKeepAliveManager } from './browser/keep-alive.js';
import { WebWorkerFflateExtractor } from './browser/worker-extractor-bridge.js';
import {
  ReceiverEngine,
  type ReceiverEngineSnapshot,
  type ReceiverItemStage,
} from './core/receiver-engine.js';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function stageBadge(stage: ReceiverItemStage): {
  label: string;
  className: string;
} {
  const map: Record<ReceiverItemStage, { label: string; className: string }> = {
    QUEUED_DOWNLOAD: {
      label: 'Xếp hàng FIFO chờ tải',
      className: 'bg-slate-800 text-slate-300 border-slate-700',
    },
    DOWNLOADING: {
      label: 'Đang tải trực tiếp từ R2 & băm SHA-256',
      className: 'bg-blue-500/20 text-blue-300 border-blue-500/40',
    },
    QUEUED_EXTRACT: {
      label: 'SHA-256 OK – Chờ luồng giải nén tuần tự',
      className: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40',
    },
    EXTRACTING: {
      label: 'Web Worker đang giải nén vào ổ đĩa',
      className: 'bg-purple-500/20 text-purple-300 border-purple-500/40',
    },
    COMPLETED: {
      label: 'Đã ghi hoàn tất vào thư mục đích',
      className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    },
    FAILED: {
      label: 'Từ chối / Lỗi bảo mật',
      className: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    },
  };
  return map[stage];
}

export function App(): React.JSX.Element {
  const dirHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const engineRef = useRef<ReceiverEngine | null>(null);
  const keepAliveRef = useRef<ChromeTabKeepAliveManager | null>(null);

  const [snapshot, setSnapshot] = useState<ReceiverEngineSnapshot | null>(null);
  const [dirAccessStatus, setDirAccessStatus] =
    useState<DirectoryAccessStatus>('NOT_SELECTED');
  const [keepAliveStatus, setKeepAliveStatus] = useState({
    wakeLockActive: false,
    audioKeepAliveActive: false,
  });

  const [apiBaseUrlInput, setApiBaseUrlInput] = useState(
    () => localStorage.getItem('us_api_base_url') ?? 'http://127.0.0.1:8787',
  );
  const [deviceNameInput, setDeviceNameInput] = useState(
    () => localStorage.getItem('us_device_name') ?? 'US-Remote-Chrome-Shop',
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  useEffect(() => {
    const keepAlive = new ChromeTabKeepAliveManager((status) => {
      setKeepAliveStatus(status);
    });
    keepAliveRef.current = keepAlive;

    const extractor = new WebWorkerFflateExtractor(() => dirHandleRef.current);
    const engine = new ReceiverEngine({
      storage: window.localStorage,
      extractor,
      onStateChange: (next) => {
        setSnapshot({ ...next });
      },
    });
    engineRef.current = engine;
    setSnapshot(engine.getSnapshot());

    void (async () => {
      if (!isFileSystemAccessSupported()) {
        setDirAccessStatus('UNSUPPORTED_BROWSER');
      } else {
        const saved = await loadSavedDirectoryHandle().catch(() => null);
        dirHandleRef.current = saved;
        const access = await queryHandleWriteAccess(saved);
        setDirAccessStatus(access);
        engine.setDirectoryAccessState({
          granted: access === 'GRANTED',
          label: saved ? saved.name : null,
        });
      }
      await engine.initialize();
    })();

    return () => {
      keepAlive.destroy();
      engine.shutdown();
    };
  }, []);

  if (!snapshot) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-300">
        Đang khởi tạo US Web Receiver...
      </div>
    );
  }

  const handleSelectDirectory = async () => {
    setUiError(null);
    try {
      const handle = await pickAndPersistTargetDirectory();
      dirHandleRef.current = handle;
      setDirAccessStatus('GRANTED');
      await keepAliveRef.current?.activateFromUserGesture();
      engineRef.current?.setDirectoryAccessState({
        granted: true,
        label: handle.name,
      });
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') {
        return;
      }
      setUiError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOneClickRestorePermission = async () => {
    setUiError(null);
    const saved = dirHandleRef.current;
    if (!saved) {
      await handleSelectDirectory();
      return;
    }
    try {
      const granted = await restoreSavedDirectoryWritePermission(saved);
      if (granted) {
        setDirAccessStatus('GRANTED');
        await keepAliveRef.current?.activateFromUserGesture();
        engineRef.current?.setDirectoryAccessState({
          granted: true,
          label: saved.name,
        });
      } else {
        setUiError(
          'Quyền ghi thư mục bị từ chối. Vui lòng bấm lại và chọn "Allow / Cho phép" trên hộp thoại Chrome.',
        );
      }
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setUiError(null);
    setBusy(true);
    try {
      await engineRef.current?.login({
        apiBaseUrl: apiBaseUrlInput,
        username,
        password,
        deviceName: deviceNameInput,
      });
      setPassword('');
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // ==========================================================================
  // View 1: Login Screen
  // ==========================================================================
  if (!snapshot.currentUser) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-8 shadow-2xl">
          <span className="inline-block rounded-full bg-emerald-500/15 border border-emerald-500/30 px-3 py-1 text-xs font-semibold text-emerald-300">
            US Remote Machine • Zero-Install Receiver
          </span>
          <h1 className="mt-3 text-2xl font-bold text-white">
            AutoFile Web Receiver (Mỹ)
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Ghim (Pin) tab Chrome này trên máy Remote Mỹ để tự động nhận, kiểm tra SHA-256 và giải nén thẳng vào ổ đĩa đích (VD: <code>D:\Shop</code>).
          </p>

          {dirAccessStatus === 'UNSUPPORTED_BROWSER' && (
            <div className="mt-4 rounded-xl bg-rose-500/15 border border-rose-500/40 p-3 text-xs text-rose-200">
              Trình duyệt này không hỗ trợ File System Access API. Bắt buộc mở trang này bằng <strong>Google Chrome</strong> hoặc <strong>Microsoft Edge</strong> trên máy Windows Mỹ.
            </div>
          )}

          {uiError && (
            <div className="mt-4 rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-sm text-rose-300">
              {uiError}
            </div>
          )}

          <form onSubmit={handleLogin} className="mt-5 space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Backend Control Plane URL
              </label>
              <input
                type="url"
                required
                value={apiBaseUrlInput}
                onChange={(e) => setApiBaseUrlInput(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Định danh Trạm Nhận Mỹ
              </label>
              <input
                type="text"
                required
                value={deviceNameInput}
                onChange={(e) => setDeviceNameInput(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Tài khoản vận hành
              </label>
              <input
                type="text"
                required
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Mật khẩu
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
            >
              {busy ? 'Đang kết nối Control Plane...' : 'Đăng nhập Trạm Nhận Mỹ'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // View 2: Pending Admin Approval Screen
  // ==========================================================================
  if (!snapshot.registeredDevice || !snapshot.registeredDevice.isApproved) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-amber-500/30 p-8 shadow-2xl">
          <span className="inline-block rounded-full bg-amber-500/15 border border-amber-500/30 px-3 py-1 text-xs font-semibold text-amber-300">
            Chờ Admin phê duyệt Trạm Nhận Mỹ (RECEIVER_US)
          </span>
          <h2 className="mt-4 text-xl font-bold text-white">
            Trình duyệt máy Mỹ đang chờ cấp quyền nhận file
          </h2>
          <p className="mt-2 text-sm text-slate-300">
            Vui lòng mở <strong>Admin Dashboard</strong> và phê duyệt thiết bị{' '}
            <code>{snapshot.deviceName}</code> (Loại: <code>RECEIVER_US</code>).
          </p>

          <div className="mt-5 space-y-2 rounded-xl bg-slate-950 border border-slate-800 p-4 text-xs">
            <div className="flex justify-between">
              <span className="text-slate-400">Device ID:</span>
              <span className="font-mono text-slate-200">
                {snapshot.registeredDevice?.id ?? 'N/A'}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-slate-400 shrink-0">Fingerprint:</span>
              <span className="font-mono text-slate-300 break-all text-right">
                {snapshot.machineFingerprint}
              </span>
            </div>
          </div>

          <div className="mt-6 flex gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await engineRef.current?.refreshSessionAndApproval();
                } finally {
                  setBusy(false);
                }
              }}
              className="flex-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
            >
              {busy ? 'Đang kiểm tra...' : 'Kiểm tra lại trạng thái duyệt'}
            </button>
            <button
              type="button"
              onClick={() => engineRef.current?.logout()}
              className="rounded-xl bg-slate-800 hover:bg-slate-700 px-4 py-2.5 text-sm font-medium text-slate-200 transition"
            >
              Đăng xuất
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // View 3: Main US Auto-Receiver Console
  // ==========================================================================
  const completedCount = snapshot.items.filter(
    (i) => i.stage === 'COMPLETED',
  ).length;
  const failedCount = snapshot.items.filter((i) => i.stage === 'FAILED').length;

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-bold text-white">
              US Remote Receiver Console
            </h1>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
                snapshot.wsConnected
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  snapshot.wsConnected ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {snapshot.wsConnected
                ? 'WebSocket Hub: ONLINE (25s Heartbeat)'
                : 'Đang kết nối lại (Fallback Poll 15s Active)'}
            </span>

            <span
              className={`rounded-full px-2.5 py-0.5 text-xs border ${
                keepAliveStatus.wakeLockActive ||
                keepAliveStatus.audioKeepAliveActive
                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
            >
              {keepAliveStatus.wakeLockActive ||
              keepAliveStatus.audioKeepAliveActive
                ? 'Anti-Sleep Keep-Alive: BẬT'
                : 'Anti-Sleep: Chờ kích hoạt click'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Trạm nhận: <strong className="text-slate-200">{snapshot.deviceName}</strong> •
            Ghim (Pin) tab này trên Chrome để nhận hàng tự động 24/7.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => void engineRef.current?.pollPendingQueueFromServer()}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-200 transition"
          >
            Đồng bộ hàng đợi ngay
          </button>
          <button
            type="button"
            onClick={() => engineRef.current?.logout()}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-slate-300 transition"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="flex-1 p-6 space-y-6 max-w-7xl w-full mx-auto">
        {uiError && (
          <div className="rounded-xl bg-rose-500/15 border border-rose-500/40 p-4 text-sm text-rose-200">
            {uiError}
          </div>
        )}

        {/* Prominent 1-Click Directory Permission Banner (Handles W3C Chrome Restart Gesture Requirement) */}
        {dirAccessStatus === 'NEEDS_USER_GESTURE_RESTORE' && (
          <section className="rounded-2xl bg-amber-500/15 border-2 border-amber-400 p-6 shadow-xl flex flex-wrap items-center justify-between gap-6">
            <div className="space-y-1.5 max-w-2xl">
              <div className="inline-block rounded-full bg-amber-400/20 px-3 py-0.5 text-xs font-bold text-amber-300">
                Trình duyệt vừa được mở lại – Cần 1 Click xác nhận bảo mật Chrome
              </div>
              <h2 className="text-xl font-bold text-white">
                Khôi phục quyền ghi tự động vào thư mục &ldquo;
                {dirHandleRef.current?.name ?? 'D:\\Shop'}&rdquo;
              </h2>
              <p className="text-sm text-amber-100/90">
                Theo chuẩn bảo mật W3C của Chrome, mỗi khi đóng hẳn trình duyệt và mở lại, bạn chỉ cần bấm
                nút bên phải <strong>1 lần duy nhất</strong> để cấp lại quyền ghi đĩa và kích hoạt chế độ chống ngủ đông tab.
              </p>
            </div>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void handleOneClickRestorePermission()}
                className="rounded-2xl bg-amber-400 hover:bg-amber-300 px-6 py-4 text-base font-extrabold text-slate-950 shadow-lg transition"
              >
                Khôi phục quyền ghi vào {dirHandleRef.current?.name ?? 'D:\\Shop'} (1-Click)
              </button>
              <button
                type="button"
                onClick={() => void handleSelectDirectory()}
                className="rounded-xl bg-slate-800 hover:bg-slate-700 px-4 py-4 text-xs font-semibold text-slate-200 transition"
              >
                Chọn thư mục khác
              </button>
            </div>
          </section>
        )}

        {dirAccessStatus === 'NOT_SELECTED' && (
          <section className="rounded-2xl bg-blue-500/10 border-2 border-blue-500/50 p-6 flex flex-wrap items-center justify-between gap-6">
            <div className="space-y-1 max-w-2xl">
              <h2 className="text-xl font-bold text-white">
                Bước duy nhất đầu ca: Cấp quyền thư mục đích (VD: D:\Shop)
              </h2>
              <p className="text-sm text-slate-300">
                Chọn thư mục trên máy Mỹ nơi toàn bộ file và thư mục sản phẩm từ 50 nhân viên Việt Nam sẽ tự động giải nén vào.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleSelectDirectory()}
              className="rounded-2xl bg-blue-600 hover:bg-blue-500 px-6 py-4 text-base font-bold text-white shadow-lg transition"
            >
              Chọn thư mục nhận hàng (D:\Shop)...
            </button>
          </section>
        )}

        {dirAccessStatus === 'GRANTED' && (
          <section className="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                Thư mục đích đang hoạt động (Tự động ghi & giải nén 100%)
              </div>
              <div className="mt-1 flex items-center gap-3">
                <code className="rounded-lg bg-slate-950 border border-emerald-500/30 px-3 py-1.5 text-sm font-mono text-emerald-300">
                  Thư mục đã cấp quyền: {snapshot.targetDirectoryLabel}
                </code>
                <span className="text-xs text-slate-400">
                  Zero Egress R2 • Kiểm tra SHA-256 & Chống ZIP-Slip kích hoạt
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleSelectDirectory()}
                className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 transition"
              >
                Đổi thư mục đích...
              </button>
              <button
                type="button"
                onClick={async () => {
                  await clearSavedDirectoryHandle();
                  dirHandleRef.current = null;
                  setDirAccessStatus('NOT_SELECTED');
                  engineRef.current?.setDirectoryAccessState({
                    granted: false,
                    label: null,
                  });
                }}
                className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs text-slate-400 transition"
              >
                Gỡ quyền
              </button>
            </div>
          </section>
        )}

        {/* Traffic Shaping Metrics Grid */}
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
            <div className="text-xs text-slate-400">
              Luồng tải R2 song song (Giới hạn 2)
            </div>
            <div className="mt-1 text-2xl font-bold text-blue-400">
              {snapshot.activeDownloadsCount} / 2
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Đang chờ FIFO: {snapshot.queuedDownloadsCount} gói
            </div>
          </div>

          <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
            <div className="text-xs text-slate-400">
              Luồng giải nén Web Worker (Tuần tự 1)
            </div>
            <div className="mt-1 text-2xl font-bold text-purple-400">
              {snapshot.activeExtractionsCount} / 1
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Đợi giải nén: {snapshot.queuedExtractionsCount} gói
            </div>
          </div>

          <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
            <div className="text-xs text-slate-400">Đã nhận & giải nén thành công</div>
            <div className="mt-1 text-2xl font-bold text-emerald-400">
              {completedCount}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Đã báo ACK COMPLETED về VN
            </div>
          </div>

          <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
            <div className="text-xs text-slate-400">Chặn bảo mật / Lỗi</div>
            <div className="mt-1 text-2xl font-bold text-rose-400">
              {failedCount}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              ZIP-Slip & SHA-256 Guard
            </div>
          </div>
        </section>

        {/* Live Transfers Feed */}
        <section className="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Nhật ký nhận & Giải nén tự động ({snapshot.items.length})
              </h2>
              <p className="text-xs text-slate-400">
                Chống nghẽn CPU/ổ cứng máy Mỹ khi 50 nhân viên VN gửi hàng đồng loạt.
              </p>
            </div>
            <button
              type="button"
              onClick={() => engineRef.current?.clearFinishedHistory()}
              className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 transition"
            >
              Xóa mục đã xong
            </button>
          </div>

          {snapshot.items.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500">
              Đang lắng nghe tín hiệu realtime từ Việt Nam... Khi nhân viên VN thả file vào Outbox, dữ liệu sẽ tự xuất hiện và giải nén tại đây.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {snapshot.items.map((item) => {
                const badge = stageBadge(item.stage);
                const dlPct =
                  item.fileSizeBytes > 0
                    ? Math.min(
                        100,
                        item.stage === 'DOWNLOADING'
                          ? Math.round(
                              (item.downloadedBytes / item.fileSizeBytes) * 100,
                            )
                          : ['QUEUED_EXTRACT', 'EXTRACTING', 'COMPLETED'].includes(
                                item.stage,
                              )
                            ? 100
                            : 0,
                      )
                    : 0;

                return (
                  <div
                    key={item.transferId}
                    className="p-4 hover:bg-slate-800/30 transition"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2.5">
                          <span className="text-sm font-semibold text-white truncate">
                            {item.originalName}
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                            {item.isFolderZipped ? 'ZIP → Giải nén tự động' : 'File gốc'}
                          </span>
                          <span className="text-xs text-slate-400">
                            {formatBytes(item.fileSizeBytes)}
                          </span>
                        </div>
                        <div className="mt-1 text-xs text-slate-400">
                          Người gửi: <strong className="text-slate-300">{item.uploadedByFullName}</strong> (
                          {item.uploadedByUsername} • {item.sourceDeviceName}) • SHA-256:{' '}
                          <code className="font-mono text-slate-500">
                            {item.sha256Hash.slice(0, 16)}…
                          </code>
                        </div>
                      </div>

                      <span
                        className={`rounded-full border px-3 py-1 text-xs font-medium ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    {item.stage !== 'QUEUED_DOWNLOAD' && (
                      <div className="mt-3 flex items-center gap-3">
                        <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full transition-all duration-200 ${
                              item.stage === 'COMPLETED'
                                ? 'bg-emerald-500'
                                : item.stage === 'FAILED'
                                  ? 'bg-rose-500'
                                  : item.stage === 'EXTRACTING'
                                    ? 'bg-purple-500'
                                    : 'bg-blue-500'
                            }`}
                            style={{ width: `${dlPct}%` }}
                          />
                        </div>
                        <span className="text-xs font-mono text-slate-400 w-12 text-right">
                          {dlPct}%
                        </span>
                      </div>
                    )}

                    {item.stage === 'EXTRACTING' && item.currentEntry && (
                      <div className="mt-1.5 text-xs font-mono text-purple-300 truncate">
                        Đang ghi ({item.extractedFilesCount} files): {item.currentEntry}
                      </div>
                    )}

                    {item.stage === 'COMPLETED' && (
                      <div className="mt-1.5 text-xs text-emerald-400">
                        Đã kiểm tra toàn vẹn SHA-256 & ghi thành công {item.extractedFilesCount} file vào thư mục đích.
                      </div>
                    )}

                    {item.errorMessage && (
                      <div className="mt-2 rounded-lg bg-rose-500/10 border border-rose-500/30 px-3 py-1.5 text-xs text-rose-300 font-mono">
                        [{item.errorCode ?? 'ERROR'}] {item.errorMessage}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
