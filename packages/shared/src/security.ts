import { MULTIPART_CHUNK_SIZE_BYTES } from './constants.js';

/**
 * Windows reserved DOS device names (case-insensitive, forbidden with or without extensions).
 */
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/** Characters forbidden inside individual Windows filename/directory segments. */
const WINDOWS_FORBIDDEN_SEGMENT_CHARS = /[<>:"|?*]/;

export type ZipSlipValidationResult =
  | {
      valid: true;
      /** Clean POSIX-normalized relative path (e.g. "ProductA/images/front.jpg"). Empty string ONLY if entry is a root "./" directory entry to skip. */
      normalizedPath: string;
      /** Individual validated path segments ready for FileSystemDirectoryHandle traversal. */
      segments: string[];
      /** True when the ZIP entry represents a directory (trailing slash). */
      isDirectory: boolean;
    }
  | {
      valid: false;
      code: 'ZIP_SLIP_BLOCKED';
      reason: string;
    };

/**
 * Defense-in-depth ZIP-Slip & Windows filesystem validator.
 * Rejects path traversal (`../`, `..\`), absolute roots (`/`, `\`, `C:\`), UNC paths (`\\host\share`),
 * NTFS Alternate Data Streams (`:`), null/control characters, trailing dots/spaces spoofing,
 * and Windows reserved device names (`CON`, `NUL`, `COM1`, etc.).
 */
export function validateArchiveEntryPath(rawEntryPath: string): ZipSlipValidationResult {
  if (typeof rawEntryPath !== 'string' || rawEntryPath.length === 0) {
    return {
      valid: false,
      code: 'ZIP_SLIP_BLOCKED',
      reason: 'Archive entry path must be a non-empty string.',
    };
  }

  if (rawEntryPath.length > 1024) {
    return {
      valid: false,
      code: 'ZIP_SLIP_BLOCKED',
      reason: 'Archive entry path exceeds maximum safe length (1024 chars).',
    };
  }

  // 1. Block null bytes and ASCII control characters (0x00 - 0x1F, 0x7F)
  for (let i = 0; i < rawEntryPath.length; i++) {
    const code = rawEntryPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Archive entry contains forbidden control character (0x${code.toString(16)}).`,
      };
    }
  }

  // 2. Block absolute Unix/Windows root prefixes & UNC paths immediately
  if (rawEntryPath.startsWith('/') || rawEntryPath.startsWith('\\')) {
    return {
      valid: false,
      code: 'ZIP_SLIP_BLOCKED',
      reason: `Absolute or UNC root path is forbidden: "${rawEntryPath}".`,
    };
  }

  // 3. Block Windows drive letters (e.g. "C:\..." or "D:foo") and NTFS Alternate Data Streams (":")
  if (rawEntryPath.includes(':')) {
    return {
      valid: false,
      code: 'ZIP_SLIP_BLOCKED',
      reason: `Drive qualifier or NTFS stream separator ":" is forbidden: "${rawEntryPath}".`,
    };
  }

  // Normalize backslashes to forward slashes
  const unified = rawEntryPath.replace(/\\/g, '/');
  const isDirectory = unified.endsWith('/');

  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;

    // Trailing slash on directory entry produces one empty final element
    if (seg === '') {
      if (i === rawSegments.length - 1 && isDirectory) {
        continue;
      }
      // Reject double slashes like "folder//evil.txt"
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Empty/duplicate path separator segment detected in "${rawEntryPath}".`,
      };
    }

    // Reject ANY parent traversal segment ("..") or dot-only traversal variations ("...", etc.)
    if (seg === '..') {
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Parent directory traversal ("..") detected in "${rawEntryPath}".`,
      };
    }

    // Benign leading "./" emitted by some zip archivers: skip "." at index 0 only if followed by real path
    if (seg === '.') {
      if (i === 0) {
        continue;
      }
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Relative dot segment (".") inside path is forbidden: "${rawEntryPath}".`,
      };
    }

    // Windows silently strips trailing dots and spaces, enabling traversal/collision tricks (e.g. ".. ")
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Windows trailing dot or space in path segment is forbidden: "${seg}".`,
      };
    }

    if (WINDOWS_FORBIDDEN_SEGMENT_CHARS.test(seg)) {
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Windows forbidden filename character in segment: "${seg}".`,
      };
    }

    // Windows reserved device names (e.g. "CON", "NUL.txt", "com1.tar.gz")
    const baseWithoutExt = seg.split('.')[0]!.trim().toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(baseWithoutExt)) {
      return {
        valid: false,
        code: 'ZIP_SLIP_BLOCKED',
        reason: `Windows reserved device name is forbidden: "${seg}".`,
      };
    }

    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0 && !isDirectory) {
    return {
      valid: false,
      code: 'ZIP_SLIP_BLOCKED',
      reason: 'Archive file entry resolved to an empty path.',
    };
  }

  return {
    valid: true,
    normalizedPath: cleanSegments.join('/'),
    segments: cleanSegments,
    isDirectory,
  };
}

/**
 * Validates that a standalone file or top-level folder name is safe to write inside D:\Shop.
 */
export function validateSafeSingleItemName(name: string): boolean {
  if (!name || name.includes('/') || name.includes('\\')) {
    return false;
  }
  const check = validateArchiveEntryPath(name);
  return check.valid && check.segments.length === 1;
}

/**
 * Strictly validates a lowercase or uppercase 64-character SHA-256 hex digest.
 */
export function isValidSha256Hex(hash: string): boolean {
  return typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash);
}

/**
 * Validates hardware/browser machine fingerprint token (16..128 safe ASCII chars).
 */
export function isValidMachineFingerprint(fingerprint: string): boolean {
  return typeof fingerprint === 'string' && /^[a-zA-Z0-9._:-]{16,128}$/.test(fingerprint);
}

/**
 * Computes exact number of multipart chunks (>= 1) for a given byte size.
 */
export function calculateTotalParts(
  fileSizeBytes: number,
  chunkSizeBytes: number = MULTIPART_CHUNK_SIZE_BYTES,
): number {
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes < 0) {
    throw new Error(`Invalid fileSizeBytes: ${fileSizeBytes}`);
  }
  if (fileSizeBytes === 0) {
    return 1;
  }
  return Math.ceil(fileSizeBytes / chunkSizeBytes);
}

/**
 * Sanitizes an original file/folder name for embedding inside an R2 object key.
 */
export function buildR2ObjectKey(params: {
  transferId: string;
  originalName: string;
  isFolderZipped: boolean;
  now?: Date;
}): string {
  const datePrefix = (params.now ?? new Date()).toISOString().slice(0, 10);
  const safeBase = params.originalName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 120);
  const finalName =
    params.isFolderZipped && !safeBase.toLowerCase().endsWith('.zip')
      ? `${safeBase}.zip`
      : safeBase || 'payload.bin';
  return `transit/${datePrefix}/${params.transferId}/${finalName}`;
}
