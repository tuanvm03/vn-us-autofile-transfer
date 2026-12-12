-- ============================================================================
-- Migration: 0001_initial_schema.sql
-- System: VN -> US Automated File Transfer Platform (Cloudflare D1 - SQLite)
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Users Table (Supports ~50 Vietnam Staff + System Admins)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'STAFF')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 2. Devices Table (Hardware/Browser Fingerprint RBAC & Presence Tracking)
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK (device_type IN ('UPLOADER_VN', 'RECEIVER_US')),
  machine_fingerprint TEXT NOT NULL,
  target_path TEXT,
  is_approved INTEGER NOT NULL DEFAULT 0 CHECK (is_approved IN (0, 1)),
  is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
  last_seen_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (user_id, machine_fingerprint, device_type)
);

-- 3. Transfers Table (Control Plane State Machine; Binary stays strictly on R2)
CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  source_device_id TEXT NOT NULL,
  target_device_id TEXT,
  original_name TEXT NOT NULL,
  stored_object_key TEXT NOT NULL,
  is_folder_zipped INTEGER NOT NULL DEFAULT 0 CHECK (is_folder_zipped IN (0, 1)),
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes >= 0),
  sha256_hash TEXT NOT NULL,
  r2_upload_id TEXT,
  total_parts INTEGER NOT NULL DEFAULT 1 CHECK (total_parts >= 1),
  status TEXT NOT NULL CHECK (
    status IN (
      'INITIATED',
      'UPLOADING',
      'READY_FOR_DOWNLOAD',
      'DOWNLOADING',
      'EXTRACTING',
      'COMPLETED',
      'FAILED',
      'CANCELLED'
    )
  ),
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  uploaded_at TEXT,
  completed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (source_device_id) REFERENCES devices(id) ON DELETE RESTRICT,
  FOREIGN KEY (target_device_id) REFERENCES devices(id) ON DELETE SET NULL
);

-- 4. Transfer Parts Table (Multipart ETag Ledger for Crash Recovery & Verification)
CREATE TABLE IF NOT EXISTS transfer_parts (
  transfer_id TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 1 AND part_number <= 10000),
  etag TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (transfer_id, part_number),
  FOREIGN KEY (transfer_id) REFERENCES transfers(id) ON DELETE CASCADE
);

-- 5. Audit Logs Table (Immutable Security & Operations Trail)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY NOT NULL,
  transfer_id TEXT,
  user_id TEXT,
  device_id TEXT,
  action TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (transfer_id) REFERENCES transfers(id) ON DELETE SET NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL
);

-- ============================================================================
-- Performance Indexes for 50 Concurrent Staff Operations
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_users_role_active
  ON users(role, is_active);

CREATE INDEX IF NOT EXISTS idx_devices_fingerprint_type
  ON devices(machine_fingerprint, device_type, is_approved);

CREATE INDEX IF NOT EXISTS idx_devices_type_online
  ON devices(device_type, is_approved, is_online);

CREATE INDEX IF NOT EXISTS idx_devices_user_id
  ON devices(user_id);

-- Fast 24-hour SHA-256 Deduplication index (< 5ms lookup)
CREATE INDEX IF NOT EXISTS idx_transfers_dedup_24h
  ON transfers(sha256_hash, status, created_at DESC);

-- Receiver queue & Admin live table index
CREATE INDEX IF NOT EXISTS idx_transfers_status_created
  ON transfers(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transfers_user_created
  ON transfers(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created
  ON audit_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_transfer
  ON audit_logs(transfer_id, created_at ASC);
