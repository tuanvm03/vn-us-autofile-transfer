# Hướng Dẫn Triển Khai Production Trên Cloudflare Free Tier ($0/tháng)

Tài liệu này hướng dẫn từng bước triển khai toàn bộ hệ thống **AutoFile VN → US** cho quy mô **50 nhân viên tại Việt Nam** và **1 máy Remote Windows tại Mỹ (`D:\Shop`)** với chi phí hạ tầng **$0/tháng** trên Cloudflare Free Tier.

---

## 1. Bảng Chứng Minh Hạn Mức $0/tháng (50 Nhân Sự, ~300 Gói Hàng/Ngày)

| Dịch vụ Cloudflare | Hạn mức Free Tier | Mức tiêu thụ thực tế (50 NV) | Cơ chế bảo vệ trong kiến trúc |
| :--- | :--- | :--- | :--- |
| **Cloudflare R2 Storage** | **10 GB-tháng** lưu trữ + **Zero Egress ($0 tải ra)** | Trung bình < 6–8 GB tĩnh tại mọi thời điểm | Lifecycle Rule xóa tự động mọi object & hủy Multipart treo sau **24 giờ** (`docs/r2-lifecycle-policy.json`) |
| **R2 Class A / B Ops** | 1.000.000 Class A + 10.000.000 Class B / tháng | ~45.000 Class A + ~15.000 Class B / tháng | Chunk lớn **8 MB** + ký batch Presigned URLs (tốn < 5% hạn mức miễn phí) |
| **Cloudflare Workers** | **100.000 requests/ngày** | ~4.000 – 8.000 requests/ngày | **Tách biệt tuyệt đối Control Plane & Data Plane**: file nhị phân đi thẳng lên R2, không qua Workers |
| **Cloudflare D1 (SQLite)** | 5.000.000 dòng đọc + 100.000 dòng ghi / ngày | ~15.000 dòng ghi / ngày | Throttle cập nhật `last_seen_at` mỗi 25s & đánh 9 chỉ mục SQL tối ưu |
| **Durable Objects** | Free Tier SQLite-backed DO (`new_sqlite_classes`) | 1 Singleton `TransferHubDO` | Dùng **WebSocket Hibernation API** + `alarm()` quét mỗi 30s |
| **Cloudflare Pages** | Băng thông tĩnh **không giới hạn** | 2 Web SPAs (`web-receiver`, `admin-dashboard`) | Static SPA build tinh gọn (< 85 KB gzip) |

---

## 2. Danh Sách Thông Tin Cấu Hình Bạn Cần Chuẩn Bị (Không Tự Bịa)

Trước khi chạy lệnh deploy, hãy đăng nhập Cloudflare Dashboard (gói Free, không bắt buộc mua gói Paid) và lấy 4 thông tin của riêng tài khoản bạn:

1. **`CLOUDFLARE_ACCOUNT_ID`**: Xem tại trang tổng quan Cloudflare Dashboard (cột bên phải) hoặc chạy `npx wrangler whoami`.
2. **`D1_DATABASE_ID`**: Sinh ra tự động ở Bước 3 bên dưới khi chạy `wrangler d1 create`.
3. **`R2_ACCESS_KEY_ID` & `R2_SECRET_ACCESS_KEY`**: Tạo trong mục **Cloudflare Dashboard → R2 Object Storage → Manage R2 API Tokens → Create Account/User API Token** với quyền **Object Read & Write** chỉ giới hạn trên bucket `vn-us-autofile-transit`.
4. **`JWT_SECRET`**: Chuỗi khóa bí mật ngẫu nhiên tối thiểu 32 bytes (sinh bằng lệnh `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`).

---

## 3. Triển Khai Từng Bước

### Bước 3.1: Đăng nhập Wrangler CLI
```powershell
npx wrangler login
npx wrangler whoami
```

### Bước 3.2: Khởi tạo Cloudflare D1 Database & Chạy Schema Migration
```powershell
# 1. Tạo D1 Database trên Cloudflare
npx wrangler d1 create vn_us_autofile_db
```
Sao chép giá trị `database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"` vừa in ra trên màn hình và thay vào dòng `database_id` trong file `apps/backend-api/wrangler.toml`. Sau đó đẩy schema 5 bảng lên D1 Production:
```powershell
pnpm run db:migrate:remote
```

### Bước 3.3: Khởi tạo Cloudflare R2 Bucket, Áp Lifecycle 24h & CORS
```powershell
# 1. Tạo R2 Bucket
npx wrangler r2 bucket create vn-us-autofile-transit

# 2. BẮT BUỘC: Tự động xóa file hoàn chỉnh sau 1 ngày (24h) để giữ dưới 10 GB Free Tier
npx wrangler r2 bucket lifecycle add vn-us-autofile-transit auto-expire-objects-24h "" --expire-days 1 -y

# 3. BẮT BUỘC: Tự động hủy các mảnh Multipart Upload treo quá 1 ngày (24h)
npx wrangler r2 bucket lifecycle add vn-us-autofile-transit abort-incomplete-mpu-24h "" --abort-multipart-days 1 -y

# 4. Kiểm tra xác nhận 2 rule đã Enabled
npx wrangler r2 bucket lifecycle list vn-us-autofile-transit
```

Tiếp theo, vào **Cloudflare Dashboard → R2 → `vn-us-autofile-transit` → Settings → CORS Policy**, dán cấu hình sau (thay domain Cloudflare Pages thực tế của bạn vào sau Bước 3.5):
```json
[
  {
    "AllowedOrigins": [
      "https://vn-us-receiver.pages.dev"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range"],
    "MaxAgeSeconds": 86400
  }
]
```

### Bước 3.4: Cài Đặt Secrets & Deploy Backend Control Plane (`apps/backend-api`)
```powershell
cd apps/backend-api

# Nạp từng biến bí mật an toàn lên Cloudflare Edge (nhập giá trị khi được hỏi)
npx wrangler secret put JWT_SECRET
npx wrangler secret put R2_ACCOUNT_ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put BOOTSTRAP_ADMIN_USERNAME
npx wrangler secret put BOOTSTRAP_ADMIN_PASSWORD

# Deploy Worker + Durable Object TransferHubDO
npx wrangler deploy
cd ../..
```
Ghi lại URL Worker sau khi deploy (ví dụ: `https://vn-us-autofile-api.<your-subdomain>.workers.dev`). Kiểm tra nhanh bằng cách mở `/api/health` để xác nhận `"dbReady": true`.

### Bước 3.5: Deploy `web-receiver` & `admin-dashboard` lên Cloudflare Pages
```powershell
# Build toàn bộ monorepo
pnpm run build

# 1. Deploy Web Receiver (cho trình duyệt Chrome máy Remote Mỹ)
npx wrangler pages project create vn-us-receiver --production-branch main
npx wrangler pages deploy apps/web-receiver/dist --project-name vn-us-receiver

# 2. Deploy Admin Dashboard (cho Quản trị viên)
npx wrangler pages project create vn-us-admin --production-branch main
npx wrangler pages deploy apps/admin-dashboard/dist --project-name vn-us-admin
```
> **Khuyến nghị bảo mật CORS**: Sau khi có 2 domain `.pages.dev`, cập nhật biến `ALLOWED_ORIGINS = "https://vn-us-receiver.pages.dev,https://vn-us-admin.pages.dev"` trong `apps/backend-api/wrangler.toml` và chạy lại `npx wrangler deploy`.

---

## 4. Đóng Gói & Vận Hành Trên 50 Máy Nhân Viên VN và Máy Remote Mỹ

### 4.1. Đóng gói file cài đặt `.exe` cho 50 máy Windows tại Việt Nam
```powershell
cd apps/upload-desktop

# Rebuild native module better-sqlite3 đúng ABI của Electron
pnpm run rebuild:electron

# Build production code
pnpm run build

# Xuất bản bộ cài NSIS & bản Portable .exe tại apps/upload-desktop/release/
npx electron-builder --config electron-builder.yml --win
```
**Quy trình bàn giao cho 50 nhân viên VN (Chỉ làm 1 lần)**:
1. Mở `AutoFile VN Uploader.exe`, nhập URL Backend Worker + tài khoản nhân viên (`nv_01..nv_50`).
2. Admin bấm **Phê duyệt ngay** thiết bị của nhân viên trên **Admin Dashboard**.
3. Mặc định app theo dõi `C:\GuiHangMy\Outbox`. Từ giây phút đó, nhân viên chỉ việc **kéo thả file/thư mục sản phẩm vào `C:\GuiHangMy\Outbox`** — mọi khâu nén, băm SHA-256, cắt chunk 8 MB, nối mạng khi rớt và xóa ZIP tạm đều tự động 100%.

### 4.2. Thiết lập trên Máy Remote Windows tại Mỹ (Không cài đặt Agent)
1. Mở **Google Chrome** trên máy Mỹ, truy cập `https://vn-us-receiver.pages.dev`, bấm chuột phải vào tab chọn **Pin (Ghim tab)**.
2. Đăng nhập tài khoản vận hành trạm Mỹ → Admin bấm **Phê duyệt ngay (`RECEIVER_US`)** trên Admin Dashboard.
3. Bấm nút **"Chọn thư mục nhận hàng (D:\Shop)"** một lần duy nhất đầu ca và chọn **Edit files / Allow**.
4. Nếu có ai lỡ tắt hẳn Chrome trên máy Mỹ rồi mở lại: giao diện hiện ngay nút vàng khổng lồ **"Khôi phục quyền ghi vào D:\Shop (1-Click)"** — bấm 1 cú click là toàn bộ hàng đợi trên R2 tự động chảy tiếp về `D:\Shop`.
