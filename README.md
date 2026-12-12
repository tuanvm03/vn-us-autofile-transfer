# VN → US Zero-Cost Automated File Transfer Platform (`vn-us-file-transfer`)

Hệ thống tự động hóa 100% quy trình vận chuyển, kiểm tra toàn vẹn, chống trùng lặp và giải nén thư mục/file sản phẩm từ **50 máy nhân viên tại Việt Nam** sang **1 máy tính Windows Remote tại Mỹ (`D:\Shop`)**, vận hành với chi phí hạ tầng **$0/tháng** trên **Cloudflare Free Tier**.

---

## Kiến Trúc Cốt Lõi & Ràng Buộc Thiết Kế

1. **Chi phí hạ tầng $0/tháng**: Tận dụng 100% Cloudflare Free Tier (`Workers`, `D1`, `R2`, `Durable Objects`, `Pages`) + `docs/r2-lifecycle-policy.json` tự động xóa file và hủy Multipart treo sau **24 giờ** (giữ lưu trữ luôn < 10 GB và miễn phí 100% băng thông tải ra R2 Zero Egress).
2. **Tách biệt tuyệt đối Control Plane & Data Plane**: Cloudflare Workers chỉ cấp JWT/RBAC, kiểm tra trùng lặp SHA-256 24h (`409 Conflict`), ký **AWS SigV4 Presigned PUT/GET URLs** và điều phối WebSocket Realtime qua Durable Objects — **không bao giờ truyền tiếp (proxy) dữ liệu nhị phân của file**.
3. **Zero-Install trên máy Remote Mỹ**: Chạy trực tiếp trên trình duyệt Google Chrome qua **File System Access API** + **IndexedDB DirectoryHandle** (khôi phục quyền ghi 1-click) + **Screen Wake Lock & Silent Audio Keep-Alive** + hàng đợi **Traffic Shaping FIFO** (tối đa 2 luồng tải R2 song song, 1 luồng giải nén tuần tự bằng `fflate` trong Web Worker). Lõi `ReceiverEngine` độc lập hoàn toàn với UI để sẵn sàng đóng gói `ReceiverPortable.exe` dự phòng khi cần.
4. **Bảo mật đa tầng**: RBAC theo tài khoản & `machine_fingerprint` thiết bị cần Admin phê duyệt; đối chiếu `IncrementalSha256` ngay trong luồng tải; lớp bảo vệ kép chặn đứng **ZIP-Slip** (cả chuẩn lẫn Polyglot Local/Central Header mismatch) trước khi chạm vào ổ đĩa `D:\Shop`.

---

## Cấu Trúc Monorepo (`pnpm` Hoisted Workspace)

```text
.
├── .npmrc                                  # node-linker=hoisted & shamefully-hoist=true (Windows/Electron)
├── package.json                            # Scripts điều phối build, typecheck, test, E2E & local dev
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── vitest.e2e.config.ts                    # Runner kiểm thử E2E xuyên suốt cả 4 ứng dụng
├── packages/
│   └── shared/                             # DTOs, Enums, WebSocket Protocol & Anti-ZIP-Slip Validators
├── apps/
│   ├── backend-api/                        # Cloudflare Workers + Hono + D1 (5 tables) + R2 SigV4 + Durable Objects + jose
│   ├── upload-desktop/                     # Electron + React + Tailwind + chokidar + archiver + better-sqlite3
│   ├── web-receiver/                       # Chrome SPA + File System Access API + IndexedDB + fflate Web Worker
│   └── admin-dashboard/                    # Admin SPA quản lý 50 nhân sự, duyệt thiết bị, tiến độ realtime & audit_logs
├── tests/
│   └── e2e/full-system.e2e.test.ts         # E2E: Đứt mạng/SQLite Resume, ZIP-Slip E2E & Tải đồng thời 50 nhân sự
└── docs/
    ├── r2-lifecycle-policy.json            # Chính sách R2 tự động xóa object & multipart treo sau 24h
    ├── r2-setup.md                         # Hướng dẫn cấu hình R2 Lifecycle & CORS
    └── production-deployment-cloudflare.md # Cẩm nang triển khai Production $0/tháng từ A-Z
```

---

## Lệnh Khởi Chạy & Kiểm Thử Nhanh (Local Development)

```powershell
# 1. Cài đặt toàn bộ dependencies
pnpm install

# 2. Khởi tạo schema 5 bảng trên Cloudflare D1 Local
pnpm run db:migrate:local

# 3. Kiểm tra kiểu dữ liệu TypeScript (strict), đóng gói toàn bộ 4 ứng dụng & chạy tất cả Unit + Integration + 50-Staff E2E Tests
pnpm run typecheck
pnpm run build
pnpm run test

# 4. Chạy môi trường phát triển cục bộ
pnpm run dev:api        # Backend Control Plane tại http://127.0.0.1:8787
pnpm run dev:receiver   # US Web Receiver tại http://localhost:5173
pnpm run dev:admin      # Admin Dashboard tại http://localhost:5174
pnpm run dev:desktop    # Electron Upload Desktop Client (VN)
```

Xem hướng dẫn triển khai lên Cloudflare Production chi tiết tại [`docs/production-deployment-cloudflare.md`](./docs/production-deployment-cloudflare.md).
