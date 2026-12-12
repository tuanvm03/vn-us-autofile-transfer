# Cloudflare R2 Data Plane Configuration ($0/month Free Tier Guardrails)

Tài liệu này định nghĩa cấu hình bắt buộc cho bucket **Cloudflare R2** nhằm đảm bảo:
1. Tổng dung lượng lưu trữ tĩnh luôn nằm dưới ngưỡng **10 GB Free Tier** (tự động xóa mọi object và hủy các phiên Multipart Upload treo sau **24 giờ / 1 ngày**).
2. Toàn bộ luồng tải lên từ Việt Nam (Electron Desktop) và tải xuống tại Mỹ (Chrome Web Receiver) đi **trực tiếp qua Presigned URLs** (Zero Egress Fees, không đi qua Cloudflare Workers).

---

## 1. Khởi tạo R2 Bucket

```bash
npx wrangler r2 bucket create vn-us-autofile-transit
```

---

## 2. Áp dụng Lifecycle Policy tự động xóa sau 24 giờ

Chính sách chuẩn được lưu tại `docs/r2-lifecycle-policy.json` (tương thích S3 `PutBucketLifecycleConfiguration`), bao gồm:
- `Expiration.Days = 1` (86.400 giây): Xóa tự động mọi file/ZIP đã upload sau 24 giờ.
- `AbortIncompleteMultipartUpload.DaysAfterInitiation = 1`: Thu hồi tự động mọi mảnh chunk 8 MB của các phiên upload dở dang quá 24 giờ.

### Cách 1: Áp dụng qua Wrangler CLI
```bash
# Xóa object hoàn chỉnh sau 1 ngày (24h)
npx wrangler r2 bucket lifecycle add vn-us-autofile-transit auto-expire-objects-24h "" --expire-days 1 -y

# Hủy các phiên Multipart Upload dở dang sau 1 ngày (24h)
npx wrangler r2 bucket lifecycle add vn-us-autofile-transit abort-incomplete-mpu-24h "" --abort-multipart-days 1 -y

# Kiểm tra lại danh sách rule đang kích hoạt
npx wrangler r2 bucket lifecycle list vn-us-autofile-transit
```

### Cách 2: Áp dụng trực tiếp file `docs/r2-lifecycle-policy.json` qua AWS CLI (S3 Endpoint của R2)
```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket vn-us-autofile-transit \
  --endpoint-url https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com \
  --lifecycle-configuration file://docs/r2-lifecycle-policy.json
```

---

## 3. Cấu hình CORS cho R2 Bucket (Bắt buộc cho Web Receiver tại Mỹ)

Để trình duyệt Chrome tại Mỹ tải trực tiếp stream nhị phân từ R2 qua Presigned GET URL và đọc được `ETag` / `Content-Length`, cấu hình CORS cho bucket như sau trên Cloudflare Dashboard (**R2 -> vn-us-autofile-transit -> Settings -> CORS Policy**):

```json
[
  {
    "AllowedOrigins": [
      "http://localhost:5173",
      "https://<YOUR_WEB_RECEIVER_PAGES_DOMAIN>.pages.dev"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range"],
    "MaxAgeSeconds": 86400
  }
]
```
