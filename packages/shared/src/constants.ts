/**
 * System-wide architectural & operational constants.
 * Strictly aligned with Cloudflare Free Tier & traffic-shaping constraints.
 */

/** 8 MB per multipart chunk (>= S3/R2 5 MB minimum part requirement). */
export const MULTIPART_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;

/** S3 / Cloudflare R2 minimum non-final part size (5 MB). */
export const MIN_R2_MULTIPART_SIZE_BYTES = 5 * 1024 * 1024;

/** S3 / Cloudflare R2 maximum part number per multipart upload. */
export const MAX_MULTIPART_PARTS = 10_000;

/** Max parallel chunk PUT uploads per file from Vietnam desktop client. */
export const UPLOAD_MAX_CONCURRENCY = 3;

/** Traffic shaping on US Remote PC: max parallel downloads from R2. */
export const RECEIVER_MAX_CONCURRENT_DOWNLOADS = 2;

/** Traffic shaping on US Remote PC: strictly 1 sequential extraction worker. */
export const RECEIVER_MAX_CONCURRENT_EXTRACTS = 1;

/** File lock & size stability wait window (ms) before packaging on Windows. */
export const FILE_STABILITY_WINDOW_MS = 3_000;

/** Polling cadence (ms) during file stability check. */
export const FILE_STABILITY_POLL_MS = 500;

/** Exponential backoff retry defaults for network resilience. */
export const RETRY_BASE_DELAY_MS = 1_000;
export const RETRY_MAX_DELAY_MS = 30_000;
export const RETRY_MAX_ATTEMPTS = 6;

/** Durable Object WebSocket heartbeat cadence (25 seconds). */
export const WS_PING_INTERVAL_MS = 25_000;

/** Consider peer stale/offline if no PONG/message arrives within 65 seconds. */
export const WS_STALE_TIMEOUT_MS = 65_000;

/** Fallback HTTP polling cadence (ms) when WebSocket is reconnecting. */
export const RECEIVER_POLL_FALLBACK_MS = 15_000;

/** Deduplication lookback window (24 hours, matching R2 object TTL). */
export const DEDUP_WINDOW_HOURS = 24;
export const DEDUP_WINDOW_MS = DEDUP_WINDOW_HOURS * 60 * 60 * 1000;

/** Presigned R2 PUT/GET URL validity duration (1 hour). */
export const PRESIGNED_URL_EXPIRES_SECONDS = 3_600;

/** Default JWT access token lifetime (12 hours shift). */
export const JWT_EXPIRES_IN_SECONDS = 12 * 60 * 60;

/** Custom HTTP headers used across Control Plane requests. */
export const HEADER_DEVICE_ID = 'x-device-id';
export const HEADER_MACHINE_FINGERPRINT = 'x-machine-fingerprint';
export const HEADER_REQUEST_ID = 'x-request-id';
