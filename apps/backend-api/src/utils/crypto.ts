/**
 * Cloudflare Workers native Web Crypto PBKDF2-HMAC-SHA256 password hashing.
 * Note: Cloudflare Workers V8 WebCrypto enforces a hard ceiling of 100,000 iterations for PBKDF2.
 */

const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTE_LENGTH = 16;
const DERIVED_KEY_BITS = 256;
const HASH_SCHEME_PREFIX = 'pbkdf2_sha256';

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Constant-time byte array comparison to prevent timing side-channel attacks.
 */
function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function derivePbkdf2Bits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const derivedBuffer = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations,
    },
    keyMaterial,
    DERIVED_KEY_BITS,
  );

  return new Uint8Array(derivedBuffer);
}

/**
 * Hashes a plaintext password into formatted storage string:
 * `pbkdf2_sha256$100000$<saltHex>$<hashHex>`
 */
export async function hashPassword(password: string): Promise<string> {
  if (!password || password.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTE_LENGTH));
  const derived = await derivePbkdf2Bits(password, salt, PBKDF2_ITERATIONS);
  return `${HASH_SCHEME_PREFIX}$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(derived)}`;
}

/**
 * Verifies a plaintext password against a stored PBKDF2 hash string in constant time.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== HASH_SCHEME_PREFIX) {
    return false;
  }

  const iterations = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 100_000) {
    return false;
  }

  const salt = hexToBytes(parts[2]!);
  const expectedHash = hexToBytes(parts[3]!);
  if (!salt || !expectedHash) {
    return false;
  }

  const actualHash = await derivePbkdf2Bits(password, salt, iterations);
  return timingSafeEqualBytes(actualHash, expectedHash);
}
