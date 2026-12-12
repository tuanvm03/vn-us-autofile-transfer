import {
  AUDIT_ACTIONS,
  TRANSFER_STATUSES,
  type TransferDto,
  type TransferStatus,
  type UserRole,
} from '@autofile/shared';
import React, { useEffect, useRef, useState } from 'react';
import {
  AdminDashboardController,
  type AdminDashboardSnapshot,
} from './core/admin-controller.js';

type AdminTab = 'TRANSFERS' | 'DEVICES' | 'USERS' | 'AUDIT_LOGS';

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

function transferStatusPill(status: TransferStatus): {
  label: string;
  className: string;
} {
  const map: Record<TransferStatus, { label: string; className: string }> = {
    INITIATED: {
      label: 'Khởi tạo',
      className: 'bg-slate-800 text-slate-300 border-slate-700',
    },
    UPLOADING: {
      label: 'Đang tải lên R2 (VN)',
      className: 'bg-blue-500/20 text-blue-300 border-blue-500/40',
    },
    READY_FOR_DOWNLOAD: {
      label: 'Chờ máy Mỹ tải',
      className: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40',
    },
    DOWNLOADING: {
      label: 'Máy Mỹ đang tải',
      className: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
    },
    EXTRACTING: {
      label: 'Đang giải nén D:\\Shop',
      className: 'bg-purple-500/20 text-purple-300 border-purple-500/40',
    },
    COMPLETED: {
      label: 'Hoàn tất 100%',
      className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    },
    FAILED: {
      label: 'Lỗi / Chặn bảo mật',
      className: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    },
    CANCELLED: {
      label: 'Đã hủy (Cancelled)',
      className: 'bg-slate-800 text-slate-400 border-slate-700',
    },
  };
  return map[status];
}

export function App(): React.JSX.Element {
  const controllerRef = useRef<AdminDashboardController | null>(null);
  const [snap, setSnap] = useState<AdminDashboardSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTab>('TRANSFERS');

  // Login State
  const [apiBaseUrlInput, setApiBaseUrlInput] = useState(
    () => localStorage.getItem('adm_api_base_url') ?? 'http://127.0.0.1:8787',
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Create Staff Form State
  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('STAFF');
  const [userSearch, setUserSearch] = useState('');

  // Reset Password Inline State
  const [resetTargetUserId, setResetTargetUserId] = useState<string | null>(
    null,
  );
  const [resetPasswordValue, setResetPasswordValue] = useState('');

  // Device Filter Tab
  const [deviceFilterMode, setDeviceFilterMode] = useState<
    'ALL' | 'PENDING' | 'RECEIVER_US' | 'UPLOADER_VN'
  >('ALL');

  useEffect(() => {
    const ctrl = new AdminDashboardController({
      storage: window.localStorage,
      onStateChange: (next) => {
        setSnap({ ...next });
      },
    });
    controllerRef.current = ctrl;
    setSnap(ctrl.getSnapshot());
    void ctrl.initialize();

    return () => {
      ctrl.shutdown();
    };
  }, []);

  if (!snap) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-300">
        Đang tải Admin Command Center...
      </div>
    );
  }

  const notifyOk = (msg: string) => {
    setBannerError(null);
    setBannerSuccess(msg);
    setTimeout(() => {
      setBannerSuccess((prev) => (prev === msg ? null : prev));
    }, 4000);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBannerError(null);
    setBusy(true);
    try {
      await controllerRef.current?.login({
        apiBaseUrl: apiBaseUrlInput,
        username,
        password,
      });
      setPassword('');
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // ==========================================================================
  // View 1: Admin Login Screen
  // ==========================================================================
  if (!snap.currentAdmin) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-8 shadow-2xl">
          <span className="inline-block rounded-full bg-indigo-500/15 border border-indigo-500/30 px-3 py-1 text-xs font-semibold text-indigo-300">
            Control Plane • Admin RBAC
          </span>
          <h1 className="mt-3 text-2xl font-bold text-white">
            AutoFile Admin Dashboard
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Trung tâm điều hành 50 nhân sự Việt Nam, duyệt thiết bị và giám sát Trạm Nhận Mỹ theo thời gian thực.
          </p>

          {bannerError && (
            <div className="mt-4 rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-sm text-rose-300">
              {bannerError}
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
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">
                Tài khoản Quản trị viên (ADMIN)
              </label>
              <input
                type="text"
                required
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-indigo-500 focus:outline-none"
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
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 py-2.5 text-sm font-semibold text-white transition"
            >
              {busy ? 'Đang xác thực quyền Admin...' : 'Đăng nhập Quản trị'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // View 2: Main Admin Operations Center
  // ==========================================================================
  const usReceivers = snap.devices.filter(
    (d) => d.deviceType === 'RECEIVER_US' && d.isApproved,
  );
  const onlineUsReceiver = usReceivers.find((d) => d.isOnline);
  const pendingDevicesCount = snap.devices.filter((d) => !d.isApproved).length;
  const duplicateHashSet = new Set(snap.duplicateSha256Set);

  const filteredDevices = snap.devices.filter((d) => {
    if (deviceFilterMode === 'PENDING') return !d.isApproved;
    if (deviceFilterMode === 'RECEIVER_US') return d.deviceType === 'RECEIVER_US';
    if (deviceFilterMode === 'UPLOADER_VN') return d.deviceType === 'UPLOADER_VN';
    return true;
  });

  const filteredUsers = snap.users.filter((u) => {
    if (!userSearch.trim()) return true;
    const q = userSearch.trim().toLowerCase();
    return (
      u.username.toLowerCase().includes(q) ||
      u.fullName.toLowerCase().includes(q)
    );
  });

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setBannerError(null);
    setBusy(true);
    try {
      const created = await controllerRef.current!.createUser({
        username: newUsername,
        fullName: newFullName,
        password: newPassword,
        role: newRole,
      });
      setNewUsername('');
      setNewFullName('');
      setNewPassword('');
      setNewRole('STAFF');
      notifyOk(`Đã tạo tài khoản nhân sự "${created.username}" thành công.`);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const inspectTransferAudit = (transfer: TransferDto) => {
    setActiveTab('AUDIT_LOGS');
    void controllerRef.current?.setAuditFilters({
      ...snap.auditFilters,
      transferId: transfer.id,
    });
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Top Global Command Header */}
      <header className="border-b border-slate-800 bg-slate-900/90 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-bold text-white">
              AutoFile Admin Command Center
            </h1>

            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
                snap.wsConnected
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  snap.wsConnected ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {snap.wsConnected ? 'Realtime Hub: LIVE' : 'Reconnecting WS...'}
            </span>

            {/* Realtime US Remote Machine Presence Indicator */}
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-0.5 text-xs font-semibold border ${
                onlineUsReceiver
                  ? 'bg-blue-500/15 text-blue-300 border-blue-500/40'
                  : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  onlineUsReceiver ? 'bg-blue-400 animate-pulse' : 'bg-rose-400'
                }`}
              />
              {onlineUsReceiver
                ? `Máy Mỹ (${onlineUsReceiver.deviceName}): ONLINE${
                    onlineUsReceiver.directoryPermissionGranted === false
                      ? ' • Chờ 1-Click Quyền Ghi'
                      : ''
                  }`
                : 'Máy Mỹ (RECEIVER_US): OFFLINE'}
            </span>

            {pendingDevicesCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab('DEVICES');
                  setDeviceFilterMode('PENDING');
                }}
                className="rounded-full bg-amber-500 hover:bg-amber-400 px-3 py-0.5 text-xs font-bold text-slate-950 transition"
              >
                {pendingDevicesCount} thiết bị chờ duyệt!
              </button>
            )}
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Quản trị viên: <strong className="text-slate-200">{snap.currentAdmin.fullName}</strong> (
            {snap.currentAdmin.username}) • Hạ tầng Cloudflare Free Tier ($0/tháng)
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() =>
              void controllerRef.current
                ?.refreshAllData()
                .then(() => notifyOk('Đã làm mới toàn bộ dữ liệu hệ thống.'))
                .catch((err) =>
                  setBannerError(err instanceof Error ? err.message : String(err)),
                )
            }
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-200 transition"
          >
            Làm mới dữ liệu
          </button>
          <button
            type="button"
            onClick={() => controllerRef.current?.logout()}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-slate-300 transition"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      {/* Navigation Tabs */}
      <nav className="border-b border-slate-800 bg-slate-900/40 px-6 flex gap-1 overflow-x-auto">
        {(
          [
            {
              id: 'TRANSFERS',
              label: `Tiến Độ Truyền File (${snap.transfersTotal})`,
            },
            {
              id: 'DEVICES',
              label: `Thiết Bị VN & Mỹ (${snap.devices.length}${
                pendingDevicesCount > 0 ? ` • ${pendingDevicesCount} chờ` : ''
              })`,
            },
            {
              id: 'USERS',
              label: `Nhân Sự (${snap.users.length})`,
            },
            {
              id: 'AUDIT_LOGS',
              label: `Audit & Bảo Mật (${snap.auditLogsTotal})`,
            },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-3 text-xs font-semibold border-b-2 transition whitespace-nowrap ${
              activeTab === tab.id
                ? 'border-indigo-500 text-white bg-indigo-500/10'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main className="flex-1 p-6 max-w-7xl w-full mx-auto space-y-5">
        {bannerError && (
          <div className="rounded-xl bg-rose-500/15 border border-rose-500/40 px-4 py-3 text-sm text-rose-200 flex justify-between items-center">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-xs text-rose-300 underline ml-4"
            >
              Đóng
            </button>
          </div>
        )}

        {bannerSuccess && (
          <div className="rounded-xl bg-emerald-500/15 border border-emerald-500/40 px-4 py-3 text-sm text-emerald-200">
            {bannerSuccess}
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 1: REALTIME TRANSFERS MONITORING, RETRY NOTIFY & FORCE CANCEL */}
        {/* ================================================================ */}
        {activeTab === 'TRANSFERS' && (
          <div className="space-y-5">
            {/* Filters Bar */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4 flex flex-wrap items-center gap-3">
              <input
                type="text"
                placeholder="Tìm tên file/folder hoặc mã SHA-256..."
                value={snap.transferFilters.search ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setTransferFilters({
                    ...snap.transferFilters,
                    search: e.target.value,
                  })
                }
                className="flex-1 min-w-[220px] rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />

              <select
                value={snap.transferFilters.status ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setTransferFilters({
                    ...snap.transferFilters,
                    status: e.target.value as TransferStatus | '',
                  })
                }
                className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-200"
              >
                <option value="">Tất cả trạng thái</option>
                {TRANSFER_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>

              <select
                value={snap.transferFilters.userId ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setTransferFilters({
                    ...snap.transferFilters,
                    userId: e.target.value,
                  })
                }
                className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-200"
              >
                <option value="">Tất cả 50 nhân viên</option>
                {snap.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.fullName} ({u.username})
                  </option>
                ))}
              </select>

              <label className="inline-flex items-center gap-1.5 text-xs text-rose-300 cursor-pointer px-2">
                <input
                  type="checkbox"
                  checked={Boolean(snap.transferFilters.onlyErrors)}
                  onChange={(e) =>
                    void controllerRef.current?.setTransferFilters({
                      ...snap.transferFilters,
                      onlyErrors: e.target.checked,
                    })
                  }
                  className="rounded border-slate-700 bg-slate-950"
                />
                Chỉ file lỗi
              </label>

              <label className="inline-flex items-center gap-1.5 text-xs text-amber-300 cursor-pointer px-2">
                <input
                  type="checkbox"
                  checked={Boolean(snap.transferFilters.onlyDuplicates)}
                  onChange={(e) =>
                    void controllerRef.current?.setTransferFilters({
                      ...snap.transferFilters,
                      onlyDuplicates: e.target.checked,
                    })
                  }
                  className="rounded border-slate-700 bg-slate-950"
                />
                File trùng SHA-256
              </label>
            </div>

            {/* Transfers Table */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 bg-slate-950/60 text-slate-400 uppercase">
                  <tr>
                    <th className="px-4 py-3">File / Thư mục</th>
                    <th className="px-4 py-3">Nhân viên & Máy VN</th>
                    <th className="px-4 py-3">Dung lượng / Mảnh</th>
                    <th className="px-4 py-3">Trạng thái Realtime</th>
                    <th className="px-4 py-3">Thời gian</th>
                    <th className="px-4 py-3 text-right">Điều hành</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {snap.transfers.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-12 text-center text-slate-500"
                      >
                        Không có phiên truyền file nào khớp bộ lọc hiện tại.
                      </td>
                    </tr>
                  ) : (
                    snap.transfers.map((t) => {
                      const pill = transferStatusPill(t.status);
                      const isDup = duplicateHashSet.has(t.sha256Hash);
                      const canRetryNotify = [
                        'READY_FOR_DOWNLOAD',
                        'DOWNLOADING',
                        'EXTRACTING',
                        'FAILED',
                      ].includes(t.status);
                      const canForceCancel = ![
                        'COMPLETED',
                        'CANCELLED',
                      ].includes(t.status);

                      return (
                        <tr
                          key={t.id}
                          className="hover:bg-slate-800/30 transition"
                        >
                          <td className="px-4 py-3.5 max-w-xs">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-semibold text-white truncate">
                                {t.originalName}
                              </span>
                              {t.isFolderZipped && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                                  ZIP
                                </span>
                              )}
                              {isDup && (
                                <span className="rounded bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                                  TRÙNG SHA-256
                                </span>
                              )}
                            </div>
                            <div className="mt-1 font-mono text-[11px] text-slate-500 truncate">
                              SHA256: {t.sha256Hash.slice(0, 20)}…
                            </div>
                            {t.errorMessage && (
                              <div className="mt-1 text-[11px] text-rose-400 font-mono">
                                [{t.errorCode}] {t.errorMessage}
                              </div>
                            )}
                          </td>

                          <td className="px-4 py-3.5">
                            <div className="font-medium text-slate-200">
                              {t.userFullName ?? t.username ?? t.userId}
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {t.sourceDeviceName ?? t.sourceDeviceId}
                            </div>
                          </td>

                          <td className="px-4 py-3.5 font-mono text-slate-300">
                            <div>{formatBytes(t.fileSizeBytes)}</div>
                            <div className="text-[11px] text-slate-500">
                              {t.uploadedPartsCount ?? t.totalParts}/{t.totalParts} parts
                            </div>
                          </td>

                          <td className="px-4 py-3.5">
                            <span
                              className={`inline-block rounded-full border px-2.5 py-1 text-[11px] font-medium ${pill.className}`}
                            >
                              {pill.label}
                            </span>
                          </td>

                          <td className="px-4 py-3.5 text-[11px] text-slate-400">
                            <div>
                              Tạo: {new Date(t.createdAt).toLocaleTimeString('vi-VN')}
                            </div>
                            {t.completedAt && (
                              <div className="text-emerald-400">
                                Xong:{' '}
                                {new Date(t.completedAt).toLocaleTimeString('vi-VN')}
                              </div>
                            )}
                          </td>

                          <td className="px-4 py-3.5 text-right space-x-1.5 whitespace-nowrap">
                            {canRetryNotify && (
                              <button
                                type="button"
                                onClick={() =>
                                  void controllerRef.current
                                    ?.retryNotifyTransfer(t.id)
                                    .then(() =>
                                      notifyOk(
                                        `Đã gửi lại tín hiệu Retry Notify tới máy Mỹ cho "${t.originalName}".`,
                                      ),
                                    )
                                    .catch((err) =>
                                      setBannerError(
                                        err instanceof Error
                                          ? err.message
                                          : String(err),
                                      ),
                                    )
                                }
                                className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-2.5 py-1 text-[11px] font-semibold text-white transition"
                              >
                                Retry Notify
                              </button>
                            )}

                            {canForceCancel && (
                              <button
                                type="button"
                                onClick={() =>
                                  void controllerRef.current
                                    ?.forceCancelTransfer(t.id)
                                    .then(() =>
                                      notifyOk(
                                        `Đã Force Cancel phiên truyền "${t.originalName}".`,
                                      ),
                                    )
                                    .catch((err) =>
                                      setBannerError(
                                        err instanceof Error
                                          ? err.message
                                          : String(err),
                                      ),
                                    )
                                }
                                className="rounded-lg bg-rose-600/80 hover:bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white transition"
                              >
                                Force Cancel
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => inspectTransferAudit(t)}
                              className="rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] text-slate-300 transition"
                            >
                              Audit
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 2: DEVICE RBAC APPROVAL & US RECEIVER ONLINE PRESENCE        */}
        {/* ================================================================ */}
        {activeTab === 'DEVICES' && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'ALL', label: `Tất cả (${snap.devices.length})` },
                  {
                    id: 'PENDING',
                    label: `Chờ phê duyệt (${pendingDevicesCount})`,
                  },
                  { id: 'RECEIVER_US', label: 'Trạm Nhận Mỹ (RECEIVER_US)' },
                  { id: 'UPLOADER_VN', label: 'Máy Nhân Viên VN (UPLOADER_VN)' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setDeviceFilterMode(f.id)}
                  className={`rounded-xl px-3.5 py-2 text-xs font-semibold border transition ${
                    deviceFilterMode === f.id
                      ? 'bg-indigo-600 border-indigo-500 text-white'
                      : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 bg-slate-950/60 text-slate-400 uppercase">
                  <tr>
                    <th className="px-4 py-3">Thiết bị</th>
                    <th className="px-4 py-3">Loại</th>
                    <th className="px-4 py-3">Tài khoản sở hữu</th>
                    <th className="px-4 py-3">Machine Fingerprint</th>
                    <th className="px-4 py-3">Kết nối Realtime</th>
                    <th className="px-4 py-3">Quyền RBAC</th>
                    <th className="px-4 py-3 text-right">Phê duyệt / Thu hồi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {filteredDevices.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-10 text-center text-slate-500"
                      >
                        Không có thiết bị nào trong mục này.
                      </td>
                    </tr>
                  ) : (
                    filteredDevices.map((d) => (
                      <tr key={d.id} className="hover:bg-slate-800/30 transition">
                        <td className="px-4 py-3.5">
                          <div className="font-semibold text-white">
                            {d.deviceName}
                          </div>
                          {d.targetPath && (
                            <div className="text-[11px] font-mono text-emerald-400">
                              Đích: {d.targetPath}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3.5">
                          <span
                            className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                              d.deviceType === 'RECEIVER_US'
                                ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                                : 'bg-blue-500/20 text-blue-300 border border-blue-500/30'
                            }`}
                          >
                            {d.deviceType}
                          </span>
                        </td>

                        <td className="px-4 py-3.5 text-slate-200">
                          <div>{d.userFullName ?? d.username ?? d.userId}</div>
                          {d.username && (
                            <div className="text-[11px] text-slate-500">
                              @{d.username}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3.5 font-mono text-[11px] text-slate-400 max-w-[200px] truncate">
                          {d.machineFingerprint}
                        </td>

                        <td className="px-4 py-3.5">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                              d.isOnline
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                d.isOnline ? 'bg-emerald-400' : 'bg-slate-500'
                              }`}
                            />
                            {d.isOnline ? 'ONLINE' : 'OFFLINE'}
                          </span>
                          {d.lastSeenAt && (
                            <div className="mt-0.5 text-[10px] text-slate-500">
                              {new Date(d.lastSeenAt).toLocaleString('vi-VN')}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3.5">
                          {d.isApproved ? (
                            <span className="rounded-full bg-emerald-500/20 border border-emerald-500/40 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                              Đã phê duyệt
                            </span>
                          ) : (
                            <span className="rounded-full bg-amber-500/20 border border-amber-500/40 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                              Chờ Admin duyệt
                            </span>
                          )}
                        </td>

                        <td className="px-4 py-3.5 text-right">
                          {d.isApproved ? (
                            <button
                              type="button"
                              onClick={() =>
                                void controllerRef.current
                                  ?.setDeviceApproval(d.id, false)
                                  .then(() =>
                                    notifyOk(
                                      `Đã thu hồi quyền thiết bị "${d.deviceName}" và ngắt kết nối tức thì.`,
                                    ),
                                  )
                                  .catch((err) =>
                                    setBannerError(
                                      err instanceof Error
                                        ? err.message
                                        : String(err),
                                    ),
                                  )
                              }
                              className="rounded-lg bg-rose-600/80 hover:bg-rose-500 px-3 py-1.5 text-xs font-semibold text-white transition"
                            >
                              Thu hồi quyền
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                void controllerRef.current
                                  ?.setDeviceApproval(d.id, true)
                                  .then(() =>
                                    notifyOk(
                                      `Đã phê duyệt thiết bị "${d.deviceName}".`,
                                    ),
                                  )
                                  .catch((err) =>
                                    setBannerError(
                                      err instanceof Error
                                        ? err.message
                                        : String(err),
                                    ),
                                  )
                              }
                              className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-white transition"
                            >
                              Phê duyệt ngay
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 3: ~50 STAFF ACCOUNT MANAGEMENT (CREATE, LOCK, RESET PW)     */}
        {/* ================================================================ */}
        {activeTab === 'USERS' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Create Staff Form */}
            <form
              onSubmit={handleCreateUser}
              className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4 h-fit"
            >
              <div>
                <h2 className="text-sm font-bold text-white">
                  Tạo tài khoản nhân viên mới
                </h2>
                <p className="text-xs text-slate-400">
                  Hỗ trợ quy mô 50+ nhân sự chuẩn bị hàng tại Việt Nam.
                </p>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Tên đăng nhập (Username)
                </label>
                <input
                  type="text"
                  required
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="VD: nv_trang_01"
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Họ và tên nhân viên
                </label>
                <input
                  type="text"
                  required
                  value={newFullName}
                  onChange={(e) => setNewFullName(e.target.value)}
                  placeholder="VD: Nguyễn Thu Trang"
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Mật khẩu khởi tạo (tối thiểu 6 ký tự)
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Phân quyền (Role)
                </label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as UserRole)}
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-white"
                >
                  <option value="STAFF">STAFF (Nhân viên gửi hàng)</option>
                  <option value="ADMIN">ADMIN (Quản trị toàn hệ thống)</option>
                </select>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 py-2.5 text-xs font-semibold text-white transition"
              >
                + Tạo tài khoản nhân sự
              </button>
            </form>

            {/* Staff Directory Table */}
            <div className="lg:col-span-2 rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden">
              <div className="p-4 border-b border-slate-800 flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-white">
                  Danh sách tài khoản ({filteredUsers.length})
                </h2>
                <input
                  type="text"
                  placeholder="Tìm nhân viên..."
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-1.5 text-xs text-white w-56"
                />
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 bg-slate-950/60 text-slate-400 uppercase">
                    <tr>
                      <th className="px-4 py-3">Nhân sự</th>
                      <th className="px-4 py-3">Vai trò</th>
                      <th className="px-4 py-3">Trạng thái</th>
                      <th className="px-4 py-3 text-right">Thao tác quản trị</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {filteredUsers.map((u) => {
                      const isSelf = u.id === snap.currentAdmin?.id;
                      return (
                        <tr
                          key={u.id}
                          className="hover:bg-slate-800/30 transition"
                        >
                          <td className="px-4 py-3.5">
                            <div className="font-semibold text-white">
                              {u.fullName}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">
                              @{u.username}
                            </div>
                          </td>

                          <td className="px-4 py-3.5">
                            <span
                              className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                                u.role === 'ADMIN'
                                  ? 'bg-indigo-500/20 text-indigo-300'
                                  : 'bg-slate-800 text-slate-300'
                              }`}
                            >
                              {u.role}
                            </span>
                          </td>

                          <td className="px-4 py-3.5">
                            {u.isActive ? (
                              <span className="text-emerald-400 font-semibold">
                                Đang hoạt động
                              </span>
                            ) : (
                              <span className="text-rose-400 font-semibold">
                                Đã khóa
                              </span>
                            )}
                          </td>

                          <td className="px-4 py-3.5 text-right space-x-2">
                            {resetTargetUserId === u.id ? (
                              <span className="inline-flex items-center gap-1.5">
                                <input
                                  type="password"
                                  placeholder="Mật khẩu mới..."
                                  value={resetPasswordValue}
                                  onChange={(e) =>
                                    setResetPasswordValue(e.target.value)
                                  }
                                  className="rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1 text-xs text-white w-32"
                                />
                                <button
                                  type="button"
                                  onClick={() =>
                                    void controllerRef.current
                                      ?.resetUserPassword(
                                        u.id,
                                        resetPasswordValue,
                                      )
                                      .then(() => {
                                        setResetTargetUserId(null);
                                        setResetPasswordValue('');
                                        notifyOk(
                                          `Đã đặt lại mật khẩu cho "${u.username}".`,
                                        );
                                      })
                                      .catch((err) =>
                                        setBannerError(
                                          err instanceof Error
                                            ? err.message
                                            : String(err),
                                        ),
                                      )
                                  }
                                  className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white"
                                >
                                  Lưu
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setResetTargetUserId(null);
                                    setResetPasswordValue('');
                                  }}
                                  className="rounded-lg bg-slate-800 px-2 py-1 text-xs text-slate-300"
                                >
                                  Hủy
                                </button>
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setResetTargetUserId(u.id);
                                    setResetPasswordValue('');
                                  }}
                                  className="rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-xs text-slate-200 transition"
                                >
                                  Reset mật khẩu
                                </button>

                                {!isSelf && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void controllerRef.current
                                        ?.updateUser(u.id, {
                                          isActive: !u.isActive,
                                        })
                                        .then(() =>
                                          notifyOk(
                                            u.isActive
                                              ? `Đã khóa tài khoản "${u.username}".`
                                              : `Đã mở khóa tài khoản "${u.username}".`,
                                          ),
                                        )
                                        .catch((err) =>
                                          setBannerError(
                                            err instanceof Error
                                              ? err.message
                                              : String(err),
                                          ),
                                        )
                                    }
                                    className={`rounded-lg px-2.5 py-1 text-xs font-semibold text-white transition ${
                                      u.isActive
                                        ? 'bg-rose-600/80 hover:bg-rose-500'
                                        : 'bg-emerald-600 hover:bg-emerald-500'
                                    }`}
                                  >
                                    {u.isActive ? 'Khóa' : 'Mở khóa'}
                                  </button>
                                )}
                              </>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* TAB 4: IMMUTABLE SECURITY & OPERATIONS AUDIT LOGS                */}
        {/* ================================================================ */}
        {activeTab === 'AUDIT_LOGS' && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-4 flex flex-wrap items-center gap-3">
              <select
                value={snap.auditFilters.action ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setAuditFilters({
                    ...snap.auditFilters,
                    action: e.target.value,
                  })
                }
                className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-200"
              >
                <option value="">Tất cả sự kiện Audit</option>
                {AUDIT_ACTIONS.map((act) => (
                  <option key={act} value={act}>
                    {act}
                  </option>
                ))}
              </select>

              <select
                value={snap.auditFilters.userId ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setAuditFilters({
                    ...snap.auditFilters,
                    userId: e.target.value,
                  })
                }
                className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-200"
              >
                <option value="">Tất cả tài khoản</option>
                {snap.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.fullName} ({u.username})
                  </option>
                ))}
              </select>

              <input
                type="text"
                placeholder="Lọc theo Transfer ID..."
                value={snap.auditFilters.transferId ?? ''}
                onChange={(e) =>
                  void controllerRef.current?.setAuditFilters({
                    ...snap.auditFilters,
                    transferId: e.target.value,
                  })
                }
                className="rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2 text-xs text-white font-mono w-64"
              />

              {(snap.auditFilters.action ||
                snap.auditFilters.userId ||
                snap.auditFilters.transferId) && (
                <button
                  type="button"
                  onClick={() =>
                    void controllerRef.current?.setAuditFilters({})
                  }
                  className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs text-slate-300 transition"
                >
                  Xóa bộ lọc
                </button>
              )}
            </div>

            <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 bg-slate-950/60 text-slate-400 uppercase">
                  <tr>
                    <th className="px-4 py-3">Thời gian</th>
                    <th className="px-4 py-3">Hành động (Action)</th>
                    <th className="px-4 py-3">Tài khoản / Thiết bị</th>
                    <th className="px-4 py-3">Transfer ID</th>
                    <th className="px-4 py-3">Chi tiết (Metadata JSON)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {snap.auditLogs.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-slate-500"
                      >
                        Không tìm thấy bản ghi audit_logs nào.
                      </td>
                    </tr>
                  ) : (
                    snap.auditLogs.map((log) => {
                      const isSecurity = log.action.startsWith('SECURITY_');
                      const isDedup = log.action.includes('DEDUP');

                      return (
                        <tr
                          key={log.id}
                          className="hover:bg-slate-800/30 transition"
                        >
                          <td className="px-4 py-3 whitespace-nowrap text-slate-400">
                            {new Date(log.createdAt).toLocaleString('vi-VN')}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span
                              className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold ${
                                isSecurity
                                  ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                  : isDedup
                                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                    : 'bg-slate-800 text-slate-200'
                              }`}
                            >
                              {log.action}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-slate-300">
                            <div>{log.username ?? log.userId ?? 'System'}</div>
                            {log.deviceName && (
                              <div className="text-[11px] text-slate-500">
                                {log.deviceName}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-slate-400">
                            {log.transferId ?? '—'}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-slate-400 max-w-md truncate">
                            {log.metadata ? JSON.stringify(log.metadata) : '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
