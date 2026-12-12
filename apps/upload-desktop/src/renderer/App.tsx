import React, { useEffect, useState } from 'react';
import type {
  DesktopAppStateDto,
  LocalJobStatus,
  LocalUploadJobDto,
} from '../shared-ipc.js';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function getStatusBadge(job: LocalUploadJobDto): {
  label: string;
  className: string;
} {
  const map: Record<LocalJobStatus, { label: string; className: string }> = {
    STABILIZING: {
      label: 'Đang chờ file ổn định (3s)',
      className: 'bg-slate-700/60 text-slate-200 border-slate-600',
    },
    PACKAGING: {
      label: 'Đang nén Stream ZIP & SHA-256',
      className: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
    },
    AWAITING_DEDUP_DECISION: {
      label: 'Trùng file 24h – Chờ xác nhận',
      className: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
    },
    UPLOADING: {
      label: `Đang tải lên R2 (${job.uploadedPartsCount}/${Math.max(1, job.totalParts)} mảnh)`,
      className: 'bg-blue-500/20 text-blue-300 border-blue-500/40',
    },
    READY_FOR_DOWNLOAD: {
      label: 'Đã lên R2 – Chờ máy Mỹ tải',
      className: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40',
    },
    DOWNLOADING: {
      label: 'Máy Mỹ đang tải về',
      className: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
    },
    EXTRACTING: {
      label: 'Máy Mỹ đang giải nén D:\\Shop',
      className: 'bg-purple-500/20 text-purple-300 border-purple-500/40',
    },
    COMPLETED: {
      label: job.tempCleaned
        ? 'Hoàn tất tại Mỹ (Đã xóa ZIP tạm)'
        : 'Hoàn tất tại Mỹ',
      className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    },
    FAILED: {
      label: 'Lỗi truyền file',
      className: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    },
    CANCELLED: {
      label: 'Đã hủy / Bỏ qua',
      className: 'bg-slate-800 text-slate-400 border-slate-700',
    },
  };
  return map[job.localStatus];
}

export function App(): React.JSX.Element {
  const [state, setState] = useState<DesktopAppStateDto | null>(null);
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState('http://127.0.0.1:8787');
  const [deviceNameInput, setDeviceNameInput] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [uiError, setUiError] = useState<string | null>(null);

  useEffect(() => {
    void window.autofileDesktop.getState().then((initial) => {
      setState(initial);
      setApiBaseUrlInput(initial.apiBaseUrl);
      setDeviceNameInput(initial.deviceName);
    });

    const unsubscribe = window.autofileDesktop.onStateChanged((next) => {
      setState(next);
    });

    return unsubscribe;
  }, []);

  if (!state) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-300">
        Đang khởi tạo hệ thống truyền file tự động VN → Mỹ...
      </div>
    );
  }

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setUiError(null);
    setBusy(true);
    try {
      const next = await window.autofileDesktop.login({
        apiBaseUrl: apiBaseUrlInput,
        username,
        password,
        deviceName: deviceNameInput,
      });
      setState(next);
      setPassword('');
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // ==========================================================================
  // View 1: Unauthenticated Login Screen
  // ==========================================================================
  if (!state.currentUser) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-8 shadow-2xl">
          <div className="mb-6">
            <span className="inline-block rounded-full bg-blue-500/10 border border-blue-500/30 px-3 py-1 text-xs font-medium text-blue-400">
              VN → US Direct R2 Pipeline
            </span>
            <h1 className="mt-3 text-2xl font-bold text-white">
              AutoFile Upload Desktop
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              Đăng nhập tài khoản nhân viên để tự động đồng bộ thư mục hàng sang máy Mỹ.
            </p>
          </div>

          {uiError && (
            <div className="mb-4 rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-sm text-rose-300">
              {uiError}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Backend Control Plane URL
              </label>
              <input
                type="url"
                required
                value={apiBaseUrlInput}
                onChange={(e) => setApiBaseUrlInput(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Tên máy tính nhân viên (Hiển thị cho Admin duyệt)
              </label>
              <input
                type="text"
                required
                value={deviceNameInput}
                onChange={(e) => setDeviceNameInput(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Tài khoản (Username)
              </label>
              <input
                type="text"
                required
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="VD: nv_lan"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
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
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3 text-xs text-slate-400">
              Mã định danh thiết bị:{' '}
              <code className="text-slate-300 font-mono break-all">
                {state.machineFingerprint}
              </code>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
            >
              {busy ? 'Đang xác thực & đăng ký thiết bị...' : 'Đăng nhập hệ thống'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // View 2: Device Awaiting Admin Approval Gate
  // ==========================================================================
  if (!state.registeredDevice || !state.registeredDevice.isApproved) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-amber-500/30 p-8 shadow-2xl">
          <div className="inline-flex items-center gap-2 rounded-full bg-amber-500/15 border border-amber-500/30 px-3 py-1 text-xs font-semibold text-amber-300">
            Chờ Admin phê duyệt thiết bị mới
          </div>
          <h2 className="mt-4 text-xl font-bold text-white">
            Máy tính chưa được cấp quyền gửi hàng
          </h2>
          <p className="mt-2 text-sm text-slate-300 leading-relaxed">
            Xin chào <strong>{state.currentUser.fullName}</strong> ({state.currentUser.username}).
            Thiết bị này đã gửi yêu cầu đăng ký lên hệ thống. Vui lòng báo Quản trị viên (Admin)
            phê duyệt thiết bị trên Admin Dashboard trước khi truyền file.
          </p>

          <div className="mt-5 space-y-2 rounded-xl bg-slate-950 border border-slate-800 p-4 text-xs">
            <div className="flex justify-between">
              <span className="text-slate-400">Tên thiết bị:</span>
              <span className="font-semibold text-white">{state.deviceName}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Mã thiết bị (ID):</span>
              <span className="font-mono text-slate-200">
                {state.registeredDevice?.id ?? 'Chưa cấp'}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-slate-400 shrink-0">Fingerprint:</span>
              <span className="font-mono text-slate-300 break-all text-right">
                {state.machineFingerprint}
              </span>
            </div>
          </div>

          {uiError && (
            <div className="mt-4 rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-xs text-rose-300">
              {uiError}
            </div>
          )}

          <div className="mt-6 flex gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setUiError(null);
                try {
                  await window.autofileDesktop.refreshDeviceApproval();
                } catch (err) {
                  setUiError(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              }}
              className="flex-1 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
            >
              {busy ? 'Đang kiểm tra...' : 'Kiểm tra lại trạng thái duyệt'}
            </button>
            <button
              type="button"
              onClick={() => void window.autofileDesktop.logout()}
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
  // View 3: Main Automated Outbox Dashboard
  // ==========================================================================
  const anyUsOnline = state.usReceivers.some((r) => r.isOnline);
  const dedupConflictJobs = state.jobs.filter(
    (j) => j.localStatus === 'AWAITING_DEDUP_DECISION' && j.dedupConflict,
  );

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Header Bar */}
      <header className="border-b border-slate-800 bg-slate-900/80 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-lg font-bold text-white">
              AutoFile VN → US Outbox
            </h1>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
                state.wsConnected
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  state.wsConnected ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {state.wsConnected ? 'Realtime Connected' : 'Đang kết nối lại...'}
            </span>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
                anyUsOnline
                  ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  anyUsOnline ? 'bg-blue-400' : 'bg-slate-500'
                }`}
              />
              {anyUsOnline
                ? 'Máy Mỹ (D:\\Shop): ONLINE'
                : 'Máy Mỹ: OFFLINE (File vẫn được lưu sẵn trên R2)'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Nhân viên: <strong className="text-slate-200">{state.currentUser.fullName}</strong> (
            {state.currentUser.username}) • Thiết bị:{' '}
            <span className="text-slate-300">{state.registeredDevice.deviceName}</span>
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => void window.autofileDesktop.pickAndEnqueueManualItems()}
            className="rounded-xl bg-blue-600 hover:bg-blue-500 px-4 py-2 text-xs font-semibold text-white transition"
          >
            + Chọn File / Thư mục gửi ngay
          </button>
          <button
            type="button"
            onClick={() => void window.autofileDesktop.logout()}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-slate-300 transition"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="flex-1 p-6 space-y-6 max-w-7xl w-full mx-auto">
        {/* Watched Outbox Folder Configuration Card */}
        <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Thư mục tự động theo dõi (Kéo thả file/folder vào đây là tự bay sang Mỹ)
              </div>
              <div className="mt-1.5 flex items-center gap-3">
                <code className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-1.5 text-sm font-mono text-emerald-300 truncate">
                  {state.watchFolderPath}
                </code>
                <button
                  type="button"
                  onClick={() => void window.autofileDesktop.openWatchFolder()}
                  className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition shrink-0"
                >
                  Mở bằng Explorer
                </button>
                <button
                  type="button"
                  onClick={() => void window.autofileDesktop.pickWatchFolder()}
                  className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition shrink-0"
                >
                  Đổi thư mục...
                </button>
              </div>
            </div>

            <div className="flex items-center gap-5">
              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={state.autoWatchEnabled}
                  onChange={(e) =>
                    void window.autofileDesktop.updateSettings({
                      autoWatchEnabled: e.target.checked,
                    })
                  }
                  className="rounded border-slate-700 bg-slate-950 text-blue-500"
                />
                Tự động quét Outbox
              </label>

              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={state.packageSingleFilesAsZip}
                  onChange={(e) =>
                    void window.autofileDesktop.updateSettings({
                      packageSingleFilesAsZip: e.target.checked,
                    })
                  }
                  className="rounded border-slate-700 bg-slate-950 text-blue-500"
                />
                Nén ZIP cả file đơn lẻ
              </label>
            </div>
          </div>
        </section>

        {/* 24-Hour SHA-256 Deduplication Warning Banners (409 Conflict) */}
        {dedupConflictJobs.length > 0 && (
          <section className="space-y-3">
            {dedupConflictJobs.map((job) => {
              const c = job.dedupConflict!;
              return (
                <div
                  key={job.localJobId}
                  className="rounded-2xl bg-amber-500/10 border border-amber-500/40 p-4 flex flex-wrap items-center justify-between gap-4"
                >
                  <div className="space-y-1">
                    <div className="text-sm font-bold text-amber-300">
                      Phát hiện trùng dữ liệu trong 24 giờ qua: &ldquo;{job.originalName}&rdquo;
                    </div>
                    <p className="text-xs text-amber-100/90">
                      File có cùng mã băm SHA-256 (<code className="font-mono">{c.sha256Hash.slice(0, 14)}…</code>)
                      đã được gửi bởi <strong>{c.uploadedByFullName}</strong> ({c.uploadedByUsername}) từ máy{' '}
                      <strong>{c.sourceDeviceName}</strong> lúc{' '}
                      {new Date(c.createdAt).toLocaleString('vi-VN')} (Trạng thái: {c.status}).
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() =>
                        void window.autofileDesktop.resolveDedupConflict({
                          localJobId: job.localJobId,
                          action: 'SKIP',
                        })
                      }
                      className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-200 transition"
                    >
                      Bỏ qua (Không gửi lại)
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void window.autofileDesktop.resolveDedupConflict({
                          localJobId: job.localJobId,
                          action: 'FORCE_RESEND',
                        })
                      }
                      className="rounded-xl bg-amber-500 hover:bg-amber-400 px-3.5 py-2 text-xs font-semibold text-slate-950 transition"
                    >
                      Bắt buộc gửi lại
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* Upload Queue & Realtime US Status Table */}
        <section className="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Tiến độ truyền file & Giải nén tại Mỹ ({state.jobs.length})
              </h2>
              <p className="text-xs text-slate-400">
                Tự động cắt mảnh 8 MB (3 luồng song song), tự nối tiếp khi rớt mạng và tự xóa ZIP tạm khi hoàn tất.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void window.autofileDesktop.clearFinishedJobs()}
              className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 transition"
            >
              Dọn lịch sử đã xong
            </button>
          </div>

          {state.jobs.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500">
              Chưa có phiên truyền file nào. Hãy kéo thả thư mục sản phẩm vào{' '}
              <code className="text-slate-400">{state.watchFolderPath}</code> để bắt đầu tự động.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {state.jobs.map((job) => {
                const badge = getStatusBadge(job);
                const pct =
                  job.fileSizeBytes > 0
                    ? Math.min(
                        100,
                        job.localStatus === 'UPLOADING'
                          ? Math.round((job.uploadedBytes / job.fileSizeBytes) * 100)
                          : ['READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING', 'COMPLETED'].includes(
                                job.localStatus,
                              )
                            ? 100
                            : 0,
                      )
                    : 0;

                return (
                  <div key={job.localJobId} className="p-4 hover:bg-slate-800/30 transition">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2.5">
                          <span className="text-sm font-semibold text-white truncate">
                            {job.originalName}
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                            {job.isDirectory ? 'Thư mục → ZIP' : job.isFolderZipped ? 'File → ZIP' : 'File gốc'}
                          </span>
                          {job.fileSizeBytes > 0 && (
                            <span className="text-xs text-slate-400">
                              {formatBytes(job.fileSizeBytes)}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 text-xs text-slate-500 truncate font-mono">
                          {job.sourcePath}
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5">
                        {job.speedBytesPerSec > 0 && job.localStatus === 'UPLOADING' && (
                          <span className="text-xs font-mono text-blue-300">
                            {formatBytes(job.speedBytesPerSec)}/s
                          </span>
                        )}

                        <span
                          className={`rounded-full border px-3 py-1 text-xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>

                        {job.localStatus === 'FAILED' && (
                          <button
                            type="button"
                            onClick={() => void window.autofileDesktop.retryJob(job.localJobId)}
                            className="rounded-lg bg-blue-600 hover:bg-blue-500 px-3 py-1 text-xs font-semibold text-white transition"
                          >
                            Thử lại
                          </button>
                        )}

                        {['PACKAGING', 'UPLOADING', 'AWAITING_DEDUP_DECISION'].includes(
                          job.localStatus,
                        ) && (
                          <button
                            type="button"
                            onClick={() => void window.autofileDesktop.cancelJob(job.localJobId)}
                            className="rounded-lg bg-slate-800 hover:bg-rose-600/80 px-2.5 py-1 text-xs font-medium text-slate-300 hover:text-white transition"
                          >
                            Hủy
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Progress Bar */}
                    {job.fileSizeBytes > 0 && job.localStatus !== 'CANCELLED' && (
                      <div className="mt-3 flex items-center gap-3">
                        <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              job.localStatus === 'COMPLETED'
                                ? 'bg-emerald-500'
                                : job.localStatus === 'FAILED'
                                  ? 'bg-rose-500'
                                  : 'bg-blue-500'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="text-xs font-mono text-slate-400 w-10 text-right">
                          {pct}%
                        </span>
                      </div>
                    )}

                    {job.errorMessage && (
                      <div className="mt-2 text-xs text-rose-400">
                        Chi tiết: {job.errorMessage}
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
