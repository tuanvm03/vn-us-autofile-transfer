import { zipSync } from 'fflate';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../backend-api/src/app.js';
import type { R2StorageProvider } from '../../../backend-api/src/services/r2-storage.js';
import type { Env } from '../../../backend-api/src/types.js';
import { createTestTransferHubNamespace } from '../../../backend-api/src/__tests__/helpers/do-hub-harness.js';
import { createInMemoryD1 } from '../../../backend-api/src/__tests__/helpers/sqlite-d1.js';
import { HEADER_DEVICE_ID, HEADER_MACHINE_FINGERPRINT } from '@autofile/shared';
import { createSinkExtractorAdapter } from '../browser/worker-extractor-bridge.js';
import {
  ReceiverEngine,
  type KeyValueStore,
} from '../core/receiver-engine.js';
import { IncrementalSha256 } from '../core/sha256-stream.js';
import {
  ZipSlipSecurityError,
  extractValidatedZipToSink,
  type TargetDirectorySink,
} from '../core/zip-security-extractor.js';

const TEST_JWT_SECRET = 'phase4-web-receiver-test-secret-key-minimum-32-characters';

class MemoryKvStore implements KeyValueStore {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/**
 * Real disk-backed `TargetDirectorySink` simulating Chrome writing into `D:\Shop` on Windows.
 */
function createNodeDiskDirectorySink(
  rootDir: string,
  writeDelayMs = 0,
): TargetDirectorySink {
  return {
    label: 'D:\\Shop',
    async ensureDirectory(segments: string[]): Promise<void> {
      await mkdir(join(rootDir, ...segments), { recursive: true });
    },
    async openFileWriter(segments: string[]) {
      const targetFile = join(rootDir, ...segments);
      await mkdir(dirname(targetFile), { recursive: true });
      const chunks: Buffer[] = [];
      return {
        async write(chunk: Uint8Array): Promise<void> {
          if (writeDelayMs > 0) {
            await new Promise((r) => setTimeout(r, writeDelayMs));
          }
          chunks.push(Buffer.from(chunk));
        },
        async close(): Promise<void> {
          await writeFile(targetFile, Buffer.concat(chunks));
        },
        async abort(): Promise<void> {
          chunks.length = 0;
        },
      };
    },
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

/**
 * Crafts a raw binary ZIP archive with arbitrary entry filenames (including malicious `../` or
 * mismatched Local-File-Header vs Central-Directory filenames) to test anti-ZIP-Slip defenses.
 */
function buildCraftedUncompressedZip(
  entries: Array<{
    localName: string;
    centralName?: string;
    content: Uint8Array;
  }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const localNameBytes = encoder.encode(entry.localName);
    const centralNameBytes = encoder.encode(entry.centralName ?? entry.localName);
    const data = Buffer.from(entry.content);

    // Local File Header (30 bytes + filename + data)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(0, 8); // store (uncompressed)
    lfh.writeUInt32LE(0, 14); // crc32 ignored by store pass-through
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(localNameBytes.length, 26);

    const localRecord = Buffer.concat([lfh, Buffer.from(localNameBytes), data]);
    localParts.push(localRecord);

    // Central Directory File Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(centralNameBytes.length, 28);
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(Buffer.concat([cdh, Buffer.from(centralNameBytes)]));
    offset += localRecord.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, centralDirBuf, eocd]));
}

describe('Phase 4 US Web Receiver: Streaming SHA-256, Two-Layer Anti-ZIP-Slip & 2-DL/1-Extract Traffic Shaper', () => {
  let tempRoot: string;
  let shopDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'autofile-phase4-'));
    shopDir = join(tempRoot, 'D_Shop');
    await mkdir(shopDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('computes identical SHA-256 digests across irregular streaming chunk boundaries', () => {
    const payload = randomBytes(512 * 1024 + 37);
    const expected = createHash('sha256').update(payload).digest('hex');

    const streamer = new IncrementalSha256();
    const oddSizes = [1, 17, 63, 64, 65, 511, 4097, 65536];
    let cursor = 0;
    let step = 0;
    while (cursor < payload.length) {
      const sliceLen = Math.min(
        oddSizes[step % oddSizes.length]!,
        payload.length - cursor,
      );
      streamer.update(payload.subarray(cursor, cursor + sliceLen));
      cursor += sliceLen;
      step++;
    }

    expect(streamer.digestHex()).toBe(expected);
  });

  it('blocks both standard ZIP-Slip archives and polyglot Local-Header vs Central-Directory spoofed ZIPs with ZERO files written to D:\\Shop', async () => {
    const sink = createNodeDiskDirectorySink(shopDir);

    // Attack 1: First entry is clean, second entry traverses out via `../../`
    const standardMaliciousZip = buildCraftedUncompressedZip([
      {
        localName: 'SKU_Safe/photo.txt',
        content: new TextEncoder().encode('legitimate-content'),
      },
      {
        localName: 'SKU_Safe/../../../Windows/System32/pwn.dll',
        content: new TextEncoder().encode('malicious-payload'),
      },
    ]);

    await expect(
      extractValidatedZipToSink(standardMaliciousZip, sink),
    ).rejects.toThrow(ZipSlipSecurityError);

    // Crucial guarantee: NOT EVEN `SKU_Safe/photo.txt` was written to D:\Shop!
    expect(await readdir(shopDir)).toHaveLength(0);

    // Attack 2: Polyglot ZIP where Central Directory says "SKU_Safe/clean.txt"
    // but Local File Header says "..\\..\\Startup\\backdoor.bat"!
    const polyglotZip = buildCraftedUncompressedZip([
      {
        localName: '..\\..\\Startup\\backdoor.bat',
        centralName: 'SKU_Safe/clean.txt',
        content: new TextEncoder().encode('polyglot-exploit'),
      },
    ]);

    await expect(extractValidatedZipToSink(polyglotZip, sink)).rejects.toThrow(
      ZipSlipSecurityError,
    );
    expect(await readdir(shopDir)).toHaveLength(0);
  });

  it('enforces Traffic Shaping (Max 2 parallel R2 downloads, Max 1 sequential extraction), auto-recovers from transient SHA-256 corruption, and reports ZIP_SLIP_BLOCKED ACK to Backend', async () => {
    const { db: d1 } = createInMemoryD1();
    let env!: Env;
    const hub = createTestTransferHubNamespace(() => env);

    const r2Objects = new Map<string, Uint8Array>();
    const corruptFirstAttemptKeys = new Set<string>();

    const testR2: R2StorageProvider = {
      async createMultipartUpload() {
        return { uploadId: `mpu_${randomBytes(4).toString('hex')}` };
      },
      async presignUploadParts({ objectKey, uploadId, partNumbers }) {
        return partNumbers.map((partNumber) => ({
          partNumber,
          uploadUrl: `https://r2-us.test/${encodeURIComponent(objectKey)}?u=${uploadId}&p=${partNumber}`,
          expiresInSeconds: 3600,
        }));
      },
      async completeMultipartUpload() {
        return { etag: '"ok"' };
      },
      async abortMultipartUpload() {
        // No-op
      },
      async presignDownloadUrl({ objectKey }) {
        return {
          downloadUrl: `https://r2-us.test/${encodeURIComponent(objectKey)}`,
          expiresInSeconds: 3600,
        };
      },
    };

    env = {
      DB: d1,
      TRANSFER_HUB: hub.namespace,
      ALLOWED_ORIGINS: '*',
      R2_BUCKET_NAME: 'vn-us-autofile-transit',
      JWT_SECRET: TEST_JWT_SECRET,
      BOOTSTRAP_ADMIN_USERNAME: 'admin',
      BOOTSTRAP_ADMIN_PASSWORD: 'AdminPassword!2026',
    };

    const backendApp = createApp({ r2Storage: testR2 });

    let currentActiveR2Gets = 0;
    let maxObservedR2GetsAtServer = 0;

    const customFetch: typeof fetch = async (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const u = new URL(urlStr);

      if (u.hostname === 'r2-us.test') {
        currentActiveR2Gets++;
        if (currentActiveR2Gets > maxObservedR2GetsAtServer) {
          maxObservedR2GetsAtServer = currentActiveR2Gets;
        }

        try {
          // Simulate transatlantic R2 streaming latency (20ms) so concurrency limits are stressed
          await new Promise((r) => setTimeout(r, 20));
          const key = decodeURIComponent(u.pathname.slice(1));
          const bytes = r2Objects.get(key);
          if (!bytes) {
            return new Response('Not Found', { status: 404 });
          }

          if (corruptFirstAttemptKeys.has(key)) {
            corruptFirstAttemptKeys.delete(key);
            const corrupted = new Uint8Array(bytes);
            corrupted[0] = corrupted[0]! ^ 0xff; // Flip bits to trigger SHA-256 mismatch!
            return new Response(corrupted, { status: 200 });
          }

          return new Response(bytes, { status: 200 });
        } finally {
          currentActiveR2Gets--;
        }
      }

      return backendApp.request(urlStr, init, env);
    };

    // 1. Bootstrap Admin & approve VN Uploader device + US Chrome Receiver device
    const loginRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'AdminPassword!2026',
        }),
      },
      env,
    );
    const adminToken = (
      (await loginRes.json()) as { data: { accessToken: string } }
    ).data.accessToken;

    const vnFp = 'vn-staff-batch-sender-1234567890abcd';
    const vnRegRes = await backendApp.request(
      'http://control.local/api/devices/register',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceName: 'PC-VN-BulkSender',
          deviceType: 'UPLOADER_VN',
          machineFingerprint: vnFp,
        }),
      },
      env,
    );
    const vnDeviceId = (
      (await vnRegRes.json()) as { data: { device: { id: string } } }
    ).data.device.id;

    await backendApp.request(
      `http://control.local/api/devices/${vnDeviceId}/approval`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isApproved: true }),
      },
      env,
    );

    // 2. Boot ReceiverEngine (simulating US Chrome tab) and approve its RECEIVER_US device
    let currentConcurrentExtractsInSink = 0;
    let maxObservedConcurrentExtractsInSink = 0;
    const baseSink = createNodeDiskDirectorySink(shopDir, 10);
    const instrumentedSink: TargetDirectorySink = {
      label: baseSink.label,
      ensureDirectory: (s) => baseSink.ensureDirectory(s),
      async openFileWriter(s) {
        currentConcurrentExtractsInSink++;
        if (
          currentConcurrentExtractsInSink > maxObservedConcurrentExtractsInSink
        ) {
          maxObservedConcurrentExtractsInSink = currentConcurrentExtractsInSink;
        }
        const writer = await baseSink.openFileWriter(s);
        return {
          write: (c) => writer.write(c),
          async close() {
            try {
              await writer.close();
            } finally {
              currentConcurrentExtractsInSink--;
            }
          },
          async abort() {
            try {
              await writer.abort();
            } finally {
              currentConcurrentExtractsInSink--;
            }
          },
        };
      },
    };

    const engine = new ReceiverEngine({
      storage: new MemoryKvStore(),
      extractor: createSinkExtractorAdapter(() => instrumentedSink),
      fetchImpl: customFetch,
      enableWebSocket: false,
      retryBaseDelayMs: 10,
      pollIntervalMs: 60_000,
    });

    const usLoginSnap = await engine.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminPassword!2026',
      deviceName: 'US-Remote-Chrome-Shop',
    });
    const usDeviceId = usLoginSnap.registeredDevice!.id;

    await backendApp.request(
      `http://control.local/api/devices/${usDeviceId}/approval`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isApproved: true }),
      },
      env,
    );

    // 3. Enqueue 14 simultaneous valid product ZIPs + 1 malicious ZIP-Slip archive (15 burst transfers!)
    const publishTransferToControlAndR2 = async (
      originalName: string,
      zipBytes: Uint8Array,
      corruptFirstDownload = false,
    ): Promise<string> => {
      const sha256Hash = createHash('sha256').update(zipBytes).digest('hex');
      const initRes = await backendApp.request(
        'http://control.local/api/transfers/init',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            [HEADER_DEVICE_ID]: vnDeviceId,
            [HEADER_MACHINE_FINGERPRINT]: vnFp,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            originalName,
            isFolderZipped: true,
            fileSizeBytes: zipBytes.byteLength,
            sha256Hash,
            forceDuplicate: true,
          }),
        },
        env,
      );
      const initData = (
        (await initRes.json()) as {
          data: { transferId: string; storedObjectKey: string };
        }
      ).data;

      r2Objects.set(initData.storedObjectKey, zipBytes);
      if (corruptFirstDownload) {
        corruptFirstAttemptKeys.add(initData.storedObjectKey);
      }

      await backendApp.request(
        `http://control.local/api/transfers/${initData.transferId}/complete`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            [HEADER_DEVICE_ID]: vnDeviceId,
            [HEADER_MACHINE_FINGERPRINT]: vnFp,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            parts: [
              {
                partNumber: 1,
                etag: 'etag-1',
                sizeBytes: zipBytes.byteLength,
              },
            ],
          }),
        },
        env,
      );

      return initData.transferId;
    };

    const validIds: string[] = [];
    for (let idx = 1; idx <= 14; idx++) {
      const folderName = `Product_Batch_${String(idx).padStart(2, '0')}`;
      const zipBytes = zipSync({
        [`${folderName}/info.txt`]: new TextEncoder().encode(
          `US Shop Product #${idx}`,
        ),
        [`${folderName}/images/hero.bin`]: new Uint8Array(
          randomBytes(8 * 1024),
        ),
      });
      // Inject transient SHA-256 bit-flip corruption on Product #3 to verify automatic discard & re-download!
      const id = await publishTransferToControlAndR2(
        folderName,
        zipBytes,
        idx === 3,
      );
      validIds.push(id);
    }

    const maliciousZip = buildCraftedUncompressedZip([
      {
        localName: '../EvilEscape.exe',
        content: new TextEncoder().encode('blocked-by-zip-slip-guard'),
      },
    ]);
    const maliciousTransferId = await publishTransferToControlAndR2(
      'Malicious_Vendor_Pack',
      maliciousZip,
    );

    // 4. Operator grants 1-click D:\Shop directory access -> drains all 15 burst items under strict Traffic Shaping!
    await engine.refreshSessionAndApproval();
    engine.setDirectoryAccessState({ granted: true, label: 'D:\\Shop' });

    await waitForCondition(() => {
      const snap = engine.getSnapshot();
      const finished = snap.items.filter(
        (i) => i.stage === 'COMPLETED' || i.stage === 'FAILED',
      );
      return finished.length === 15;
    }, 15_000);

    const finalSnap = engine.getSnapshot();

    // Strict Traffic Shaping assertions:
    // - Max 2 parallel downloads observed at BOTH engine and simulated R2 server!
    expect(finalSnap.peakConcurrentDownloadsObserved).toBeLessThanOrEqual(2);
    expect(maxObservedR2GetsAtServer).toBeLessThanOrEqual(2);
    expect(maxObservedR2GetsAtServer).toBe(2);

    // - Strictly 1 sequential extraction!
    expect(finalSnap.peakConcurrentExtractionsObserved).toBe(1);
    expect(maxObservedConcurrentExtractsInSink).toBe(1);

    // All 14 legitimate folders extracted cleanly into D:\Shop (including #3 after SHA-256 mismatch auto-retry!)
    for (let idx = 1; idx <= 14; idx++) {
      const folderName = `Product_Batch_${String(idx).padStart(2, '0')}`;
      const extractedText = await readFile(
        join(shopDir, folderName, 'info.txt'),
        'utf8',
      );
      expect(extractedText).toBe(`US Shop Product #${idx}`);
    }

    const item3 = finalSnap.items.find(
      (i) => i.originalName === 'Product_Batch_03',
    )!;
    expect(item3.stage).toBe('COMPLETED');
    expect(item3.attemptCount).toBe(2); // Attempt #1 rejected due to SHA-256 mismatch, Attempt #2 succeeded!

    // Malicious ZIP-Slip archive was blocked, nothing escaped outside D:\Shop, and Backend received FAILED + ZIP_SLIP_BLOCKED ACK!
    expect(existsSync(join(tempRoot, 'EvilEscape.exe'))).toBe(false);
    const maliciousItem = finalSnap.items.find(
      (i) => i.transferId === maliciousTransferId,
    )!;
    expect(maliciousItem.stage).toBe('FAILED');
    expect(maliciousItem.errorCode).toBe('ZIP_SLIP_BLOCKED');

    const backendMaliciousRes = await backendApp.request(
      `http://control.local/api/transfers/${maliciousTransferId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    );
    const backendMalicious = (
      (await backendMaliciousRes.json()) as {
        data: { transfer: { status: string; errorCode: string } };
      }
    ).data.transfer;
    expect(backendMalicious.status).toBe('FAILED');
    expect(backendMalicious.errorCode).toBe('ZIP_SLIP_BLOCKED');

    engine.shutdown();
  });
});
