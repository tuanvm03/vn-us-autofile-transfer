import { describe, expect, it } from 'vitest';
import {
  buildR2ObjectKey,
  calculateTotalParts,
  isValidMachineFingerprint,
  isValidSha256Hex,
  validateArchiveEntryPath,
  validateSafeSingleItemName,
} from '../security.js';
import { MULTIPART_CHUNK_SIZE_BYTES } from '../constants.js';
import { parseWsClientMessage } from '../ws-events.js';

describe('ZIP-Slip & Windows Archive Path Security Guard', () => {
  it('accepts clean relative file and nested folder paths', () => {
    const fileRes = validateArchiveEntryPath('SKU-10294/images/main_01.jpg');
    expect(fileRes).toEqual({
      valid: true,
      normalizedPath: 'SKU-10294/images/main_01.jpg',
      segments: ['SKU-10294', 'images', 'main_01.jpg'],
      isDirectory: false,
    });

    const dirRes = validateArchiveEntryPath('SKU-10294/images/');
    expect(dirRes).toEqual({
      valid: true,
      normalizedPath: 'SKU-10294/images',
      segments: ['SKU-10294', 'images'],
      isDirectory: true,
    });
  });

  it('normalizes benign leading "./" prefix safely', () => {
    const res = validateArchiveEntryPath('./ShopBatch01/description.txt');
    expect(res.valid).toBe(true);
    if (res.valid) {
      expect(res.normalizedPath).toBe('ShopBatch01/description.txt');
      expect(res.segments).toEqual(['ShopBatch01', 'description.txt']);
    }
  });

  it.each([
    '../evil.exe',
    '..\\evil.bat',
    'product/../../Windows/System32/cmd.exe',
    'product\\..\\..\\Startup\\backdoor.vbs',
    '/etc/passwd',
    '\\Windows\\win.ini',
    '\\\\192.168.1.10\\c$\\payload.dll',
    'C:\\Users\\Administrator\\Desktop\\pwn.exe',
    'D:/Shop/../outside.txt',
    'file.txt:Zone.Identifier',
    'folder/.. /trick.txt',
    'folder/trailingdot./file.txt',
    'folder/CON.txt',
    'NUL',
    'LPT1.doc',
    'bad\x00null.jpg',
    'folder//double-slash.png',
    '',
  ])('blocks malicious or unsafe archive entry path: %s', (maliciousPath) => {
    const result = validateArchiveEntryPath(maliciousPath);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.code).toBe('ZIP_SLIP_BLOCKED');
    }
  });

  it('validates single item names strictly', () => {
    expect(validateSafeSingleItemName('Product_Photo_01.png')).toBe(true);
    expect(validateSafeSingleItemName('../Product.png')).toBe(false);
    expect(validateSafeSingleItemName('sub/Product.png')).toBe(false);
    expect(validateSafeSingleItemName('COM1.png')).toBe(false);
  });
});

describe('Checksum, Fingerprint, Multipart & R2 Key Helpers', () => {
  it('validates SHA-256 hex digests', () => {
    expect(
      isValidSha256Hex('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
    ).toBe(true);
    expect(isValidSha256Hex('short_hash')).toBe(false);
    expect(
      isValidSha256Hex('z3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
    ).toBe(false);
  });

  it('validates machine fingerprints', () => {
    expect(isValidMachineFingerprint('vn-win11-8f9c2a1b4d6e7f01')).toBe(true);
    expect(isValidMachineFingerprint('too-short')).toBe(false);
    expect(isValidMachineFingerprint('bad space fingerprint 12345678')).toBe(false);
  });

  it('calculates 8MB multipart chunks accurately', () => {
    expect(calculateTotalParts(0)).toBe(1);
    expect(calculateTotalParts(MULTIPART_CHUNK_SIZE_BYTES)).toBe(1);
    expect(calculateTotalParts(MULTIPART_CHUNK_SIZE_BYTES + 1)).toBe(2);
    expect(calculateTotalParts(25 * 1024 * 1024)).toBe(4);
  });

  it('builds deterministic date-partitioned R2 keys', () => {
    const key = buildR2ObjectKey({
      transferId: 'tr_01J9XYZ',
      originalName: 'Áo Thun Mỹ #1',
      isFolderZipped: true,
      now: new Date('2026-12-10T06:00:00.000Z'),
    });
    expect(key).toBe('transit/2026-12-10/tr_01J9XYZ/_o_Thun_M_1.zip');
  });

  it('parses WebSocket client messages safely', () => {
    expect(parseWsClientMessage('{"type":"PING","sentAt":"2026-12-10T00:00:00Z"}')).toEqual({
      type: 'PING',
      sentAt: '2026-12-10T00:00:00Z',
    });
    expect(parseWsClientMessage('not-json')).toBeNull();
    expect(parseWsClientMessage('{"type":"UNKNOWN"}')).toBeNull();
  });
});
