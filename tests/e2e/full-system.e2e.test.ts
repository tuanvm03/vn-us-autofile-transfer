import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  type CompletedPartDto,
  type WsServerMessage,
} from '@autofile/shared';
import { zipSync } from 'fflate';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdminDashboardController,
  type AdminKvStorage,
} from '../../apps/admin-dashboard/src/core/admin-controller.js';
import { createApp } from '../../apps/backend-api/src/app.js';
import type { R2StorageProvider } from '../../apps/backend-api/src/services/r2-storage.js';
import type { Env } from '../../apps/backend-api/src/types.js';
import {
  MockLinkedWebSocket,
  createTestTransferHubNamespace,
  type TestHubHarness,
} from '../../apps/backend-api/src/__tests__/helpers/do-hub-harness.js';
import { createInMemoryD1 } from '../../apps/backend-api/src/__tests__/helpers/sqlite-d1.js';
import { DesktopTransferCoordinator } from '../../apps/upload-desktop/src/main/coordinator.js';
import { createSinkExtractorAdapter } from '../../apps/web-receiver/src/browser/worker-extractor-bridge.js';
import {
  ReceiverEngine,
  type KeyValueStore,
} from '../../apps/web-receiver/src/core/receiver-engine.js';
import type { TargetDirectorySink } from '../../apps/web-receiver/src/core/zip-security-extractor.js';

const E2E_JWT_SECRET =
  'phase6-full-system-e2e-jwt-secret-key-minimum-32-characters-long';

class MemoryKv implements KeyValueStore, AdminKvStorage {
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
 * Real binary-stitching Cloudflare R2 Data Plane Emulator:
 * Stores uploaded 8 MB chunks by `(uploadId, partNumber)`, verifies ETags,
 * concatenates binary parts in order upon `completeMultipartUpload`, and streams
 * the exact stitched bytes in 64 KB packets to the US Web Receiver over Presigned GET URLs!
 */
class StitchingR2DataPlane implements R2StorageProvider {
  public readonly multipartChunks = new Map<
    string,
    Map<number, { etag: string; data: Buffer }>
  >();
  public readonly objects = new Map<string, Buffer>();
  public readonly partPutAttempts = new Map<string, number>();
  public simulateNetworkOutageOnPart: number | null = null;
  public currentActiveDownloads = 0;
  public maxConcurrentDownloadsAtR2 = 0;

  async createMultipartUpload(): Promise<{ uploadId: string }> {
    const uploadId = `r2e2e_${randomBytes(6).toString('hex')}`;
    this.multipartChunks.set(uploadId, new Map());
    return { uploadId };
  }

  async presignUploadParts(params: {
    objectKey: string;
    uploadId: string;
    partNumbers: number[];
  }) {
    return params.partNumbers.map((partNumber) => ({
      partNumber,
      uploadUrl: `https://r2-e2e.cloudflarestorage.test/${encodeURIComponent(params.objectKey)}?uploadId=${encodeURIComponent(params.uploadId)}&partNumber=${partNumber}`,
      expiresInSeconds: 3600,
    }));
  }

  async completeMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
    parts: CompletedPartDto[];
  }): Promise<{ etag: string | null }> {
    const uploadedMap = this.multipartChunks.get(params.uploadId);
    if (!uploadedMap) {
      throw new Error(`Unknown R2 uploadId: ${params.uploadId}`);
    }

    const sorted = [...params.parts].sort(
      (a, b) => a.partNumber - b.partNumber,
    );
    const buffers: Buffer[] = [];

    for (const p of sorted) {
      const stored = uploadedMap.get(p.partNumber);
      if (!stored) {
        throw new Error(`Missing uploaded R2 binary part #${p.partNumber}`);
      }
      const cleanReqEtag = p.etag.replace(/^"+|"+$/g, '');
      if (stored.etag !== cleanReqEtag) {
        throw new Error(
          `ETag mismatch on part #${p.partNumber}: expected ${stored.etag}, got ${cleanReqEtag}`,
        );
      }
      buffers.push(stored.data);
    }

    const stitchedObject = Buffer.concat(buffers);
    this.objects.set(params.objectKey, stitchedObject);
    this.multipartChunks.delete(params.uploadId);

    const finalEtag = `"${createHash('md5').update(stitchedObject).digest('hex')}-${sorted.length}"`;
    return { etag: finalEtag };
  }

  async abortMultipartUpload(params: { uploadId: string }): Promise<void> {
    this.multipartChunks.delete(params.uploadId);
  }

  async presignDownloadUrl(params: { objectKey: string }) {
    return {
      downloadUrl: `https://r2-e2e.cloudflarestorage.test/${encodeURIComponent(params.objectKey)}`,
      expiresInSeconds: 3600,
    };
  }

  async handleDirectDataPlaneHttp(
    url: URL,
    init?: RequestInit,
  ): Promise<Response> {
    const method = (init?.method ?? 'GET').toUpperCase();
    const objectKey = decodeURIComponent(url.pathname.slice(1));

    if (method === 'PUT') {
      const uploadId = url.searchParams.get('uploadId') ?? '';
      const partNumber = Number(url.searchParams.get('partNumber'));
      const counterKey = `${uploadId}:${partNumber}`;
      this.partPutAttempts.set(
        counterKey,
        (this.partPutAttempts.get(counterKey) ?? 0) + 1,
      );

      if (
        this.simulateNetworkOutageOnPart !== null &&
        partNumber === this.simulateNetworkOutageOnPart
      ) {
        throw new TypeError(
          `Simulated transatlantic network outage during PUT part #${partNumber}`,
        );
      }

      const rawBuf = Buffer.from(
        await new Request(url.toString(), init).arrayBuffer(),
      );
      const etag = createHash('md5').update(rawBuf).digest('hex');
      let partMap = this.multipartChunks.get(uploadId);
      if (!partMap) {
        partMap = new Map();
        this.multipartChunks.set(uploadId, partMap);
      }
      partMap.set(partNumber, { etag, data: rawBuf });

      return new Response(null, {
        status: 200,
        headers: { ETag: `"${etag}"` },
      });
    }

    if (method === 'GET') {
      this.currentActiveDownloads++;
      if (this.currentActiveDownloads > this.maxConcurrentDownloadsAtR2) {
        this.maxConcurrentDownloadsAtR2 = this.currentActiveDownloads;
      }

      const obj = this.objects.get(objectKey);
      if (!obj) {
        this.currentActiveDownloads--;
        return new Response('Object Not Found on R2', { status: 404 });
      }

      // Stream response in 64 KB chunks to exercise IncrementalSha256 ReadableStream reader
      const CHUNK_BYTES = 64 * 1024;
      let cursor = 0;
      const self = this;

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((r) => setTimeout(r, 4));
          if (cursor >= obj.length) {
            self.currentActiveDownloads--;
            controller.close();
            return;
          }
          const end = Math.min(cursor + CHUNK_BYTES, obj.length);
          controller.enqueue(new Uint8Array(obj.subarray(cursor, end)));
          cursor = end;
        },
        cancel() {
          self.currentActiveDownloads--;
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Length': String(obj.length),
          'Content-Type': 'application/octet-stream',
        },
      });
    }

    return new Response('Method Not Allowed', { status: 405 });
  }
}

function createDiskShopSink(
  shopRootDir: string,
  perWriteDelayMs = 2,
): {
  sink: TargetDirectorySink;
  getMaxConcurrentWriters: () => number;
} {
  let activeWriters = 0;
  let maxConcurrentWriters = 0;

  const sink: TargetDirectorySink = {
    label: 'D:\\Shop',
    async ensureDirectory(segments: string[]): Promise<void> {
      await mkdir(join(shopRootDir, ...segments), { recursive: true });
    },
    async openFileWriter(segments: string[]) {
      activeWriters++;
      if (activeWriters > maxConcurrentWriters) {
        maxConcurrentWriters = activeWriters;
      }
      const fullPath = join(shopRootDir, ...segments);
      await mkdir(dirname(fullPath), { recursive: true });
      const buffers: Buffer[] = [];

      return {
        async write(chunk: Uint8Array): Promise<void> {
          if (perWriteDelayMs > 0) {
            await new Promise((r) => setTimeout(r, perWriteDelayMs));
          }
          buffers.push(Buffer.from(chunk));
        },
        async close(): Promise<void> {
          try {
            await writeFile(fullPath, Buffer.concat(buffers));
          } finally {
            activeWriters--;
          }
        },
        async abort(): Promise<void> {
          buffers.length = 0;
          activeWriters--;
        },
      };
    },
  };

  return {
    sink,
    getMaxConcurrentWriters: () => maxConcurrentWriters,
  };
}

function craftRawZipArchive(
  entries: Array<{
    localName: string;
    centralName?: string;
    content: Uint8Array;
  }>,
): Uint8Array {
  const enc = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const lName = enc.encode(e.localName);
    const cName = enc.encode(e.centralName ?? e.localName);
    const body = Buffer.from(e.content);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(body.length, 22);
    lfh.writeUInt16LE(lName.length, 26);

    const lRec = Buffer.concat([lfh, Buffer.from(lName), body]);
    locals.push(lRec);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(body.length, 24);
    cdh.writeUInt16LE(cName.length, 28);
    cdh.writeUInt32LE(offset, 42);

    centrals.push(Buffer.concat([cdh, Buffer.from(cName)]));
    offset += lRec.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...locals, cdBuf, eocd]));
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  pollMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`E2E waitFor timed out after ${timeoutMs}ms`);
}

describe('Phase 6 Full-System E2E Suite (VN Upload Desktop ↔ Cloudflare Workers/D1/DO/R2 ↔ US Chrome Receiver ↔ Admin Dashboard)', () => {
  let tempRoot: string;
  let usShopDir: string;
  let vnOutboxDir: string;
  let vnDataDir: string;
  let env: Env;
  let hub: TestHubHarness;
  let r2: StitchingR2DataPlane;
  let backendApp: ReturnType<typeof createApp>;
  let unifiedFetch: typeof fetch;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'autofile-phase6-e2e-'));
    usShopDir = join(tempRoot, 'US_Remote_D_Shop');
    vnOutboxDir = join(tempRoot, 'VN_Staff_Outbox');
    vnDataDir = join(tempRoot, 'VN_Desktop_AppData');

    await mkdir(usShopDir, { recursive: true });
    await mkdir(vnOutboxDir, { recursive: true });
    await mkdir(vnDataDir, { recursive: true });

    const { db: d1 } = createInMemoryD1();
    r2 = new StitchingR2DataPlane();
    hub = createTestTransferHubNamespace(() => env);

    env = {
      DB: d1,
      TRANSFER_HUB: hub.namespace,
      ALLOWED_ORIGINS: '*',
      R2_BUCKET_NAME: 'vn-us-autofile-transit',
      JWT_SECRET: E2E_JWT_SECRET,
      BOOTSTRAP_ADMIN_USERNAME: 'admin',
      BOOTSTRAP_ADMIN_PASSWORD: 'AdminMasterPassword!2026',
    };

    backendApp = createApp({ r2Storage: r2 });

    unifiedFetch = async (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const parsed = new URL(urlStr);

      if (parsed.hostname === 'r2-e2e.cloudflarestorage.test') {
        return r2.handleDirectDataPlaneHttp(parsed, init);
      }

      return backendApp.request(urlStr, init, env);
    };
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  /**
   * Connects an in-process Durable Object WebSocket session and forwards live server pushes
   * directly into the target consumer callback (`DesktopTransferCoordinator`, `ReceiverEngine`, or `AdminDashboardController`).
   */
  async function attachLiveHubSocket(
    wsQueryPath: string,
    onEvent: (ev: WsServerMessage) => void | Promise<void>,
  ): Promise<{ socket: MockLinkedWebSocket; drainNewMessages: () => Promise<void> }> {
    const res = (await backendApp.request(
      `http://control.local${wsQueryPath}`,
      { headers: { Upgrade: 'websocket' } },
      env,
    )) as Response & { webSocket?: MockLinkedWebSocket };

    if (res.status !== 101 || !res.webSocket) {
      throw new Error(`Failed to open DO WebSocket (${res.status}): ${wsQueryPath}`);
    }

    const clientWs = res.webSocket;
    let cursor = 0;

    const drainNewMessages = async () => {
      while (cursor < clientWs.receivedMessages.length) {
        const msg = clientWs.receivedMessages[cursor++]!;
        await onEvent(msg);
      }
    };

    return { socket: clientWs, drainNewMessages };
  }

  it('E2E Scenario 1: Drag-and-drop Outbox -> 8MBx3 Multipart -> Network Crash & SQLite Resume -> Direct R2 Stitch -> US Chrome Extract to D:\\Shop -> VN Auto Temp ZIP Cleanup', async () => {
    // 1. Admin logs into Admin Dashboard & creates Vietnam Staff "nv_mai"
    const adminCtrl = new AdminDashboardController({
      storage: new MemoryKv(),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
    });
    await adminCtrl.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
    });
    await adminCtrl.createUser({
      username: 'nv_mai',
      fullName: 'Đỗ Tuyết Mai',
      password: 'MaiPassword!2026',
      role: 'STAFF',
    });

    const adminTokenRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'AdminMasterPassword!2026',
        }),
      },
      env,
    );
    const adminJwt = (
      (await adminTokenRes.json()) as { data: { accessToken: string } }
    ).data.accessToken;

    // 2. US Remote Chrome Web Receiver logs in & registers RECEIVER_US
    const { sink: usDiskSink } = createDiskShopSink(usShopDir, 1);
    const usReceiver = new ReceiverEngine({
      storage: new MemoryKv(),
      extractor: createSinkExtractorAdapter(() => usDiskSink),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
      retryBaseDelayMs: 10,
      pollIntervalMs: 60_000,
    });
    const usInitialSnap = await usReceiver.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
      deviceName: 'US-Chrome-Texas-Shop',
    });
    const usDeviceId = usInitialSnap.registeredDevice!.id;

    // 3. Vietnam Desktop Client logs in & registers UPLOADER_VN (with Chokidar watching `vnOutboxDir`)
    let activeVnCoord: DesktopTransferCoordinator | null = null;
    const vnCoord1 = new DesktopTransferCoordinator({
      dataDir: vnDataDir,
      defaultWatchDir: vnOutboxDir,
      stabilityWindowMs: 350,
      retryBaseDelayMs: 10,
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
    });
    (vnCoord1.uploader as unknown as { maxRetryAttempts: number }).maxRetryAttempts = 2;
    activeVnCoord = vnCoord1;

    const vnInitialSnap = await vnCoord1.login({
      apiBaseUrl: 'http://control.local',
      username: 'nv_mai',
      password: 'MaiPassword!2026',
      deviceName: 'PC-Mai-TanBinh',
    });
    const vnDeviceId = vnInitialSnap.registeredDevice!.id;
    const vnToken = vnCoord1.db.getSetting('accessToken');

    // 4. Admin approves BOTH Vietnam PC and US Chrome Receiver on Admin Dashboard!
    await adminCtrl.refreshAllData();
    await adminCtrl.setDeviceApproval(usDeviceId, true, 'D:\\Shop');
    await adminCtrl.setDeviceApproval(vnDeviceId, true);

    await usReceiver.refreshSessionAndApproval();
    usReceiver.setDirectoryAccessState({ granted: true, label: 'D:\\Shop' });
    await vnCoord1.refreshDeviceApproval();

    // Wire live Durable Object WebSocket push pump connecting DO Hub -> US Receiver, VN Desktop & Admin Dashboard!
    const adminWs = await attachLiveHubSocket(
      `/api/ws?token=${encodeURIComponent(adminJwt)}`,
      (ev) => adminCtrl.handleWsEvent(ev),
    );
    const usWs = await attachLiveHubSocket(
      `/api/ws?token=${encodeURIComponent(adminJwt)}&deviceId=${usDeviceId}&fingerprint=${usInitialSnap.machineFingerprint}`,
      (ev) => usReceiver.handleWsEvent(ev),
    );
    const vnWs = await attachLiveHubSocket(
      `/api/ws?token=${encodeURIComponent(vnToken)}&deviceId=${vnDeviceId}&fingerprint=${vnInitialSnap.machineFingerprint}`,
      async (ev) => {
        if (activeVnCoord) {
          await activeVnCoord.handleRealtimeWsEvent(ev);
        }
      },
    );

    const pumpTimer = setInterval(() => {
      void adminWs.drainNewMessages();
      void usWs.drainNewMessages();
      void vnWs.drainNewMessages();
    }, 25);

    try {
      // 5. Simulate Network Outage on Part #3 of a 19 MB product folder (3 x 8 MB multipart chunks: 8MB + 8MB + ~3MB)
      r2.simulateNetworkOutageOnPart = 3;

      const droppedSkuDir = join(vnOutboxDir, 'Ao_Khoac_Mua_Dong_US_99');
      await mkdir(join(droppedSkuDir, 'gallery'), { recursive: true });
      const img1Bytes = randomBytes(10 * 1024 * 1024); // 10 MB random photo asset 1
      const img2Bytes = randomBytes(9 * 1024 * 1024); // 9 MB random photo asset 2
      const specJson = JSON.stringify({
        sku: 'AK-US-99',
        priceUsd: 89.99,
        sizes: ['S', 'M', 'L', 'XL'],
      });

      await writeFile(join(droppedSkuDir, 'gallery', 'hero_raw_1.bin'), img1Bytes);
      await writeFile(join(droppedSkuDir, 'gallery', 'hero_raw_2.bin'), img2Bytes);
      await writeFile(join(droppedSkuDir, 'listing.json'), specJson);

      // Chokidar automatically detects folder in Outbox, waits for stability, zips stream, uploads Parts 1 & 2, and hits network drop on Part 3!
      await waitFor(() => {
        const jobs = vnCoord1.db.listJobs();
        return jobs.length === 1 && jobs[0]!.localStatus === 'FAILED';
      }, 15_000);

      const interruptedJob = vnCoord1.db.listJobs()[0]!;
      const r2UploadId = interruptedJob.r2UploadId!;
      expect(interruptedJob.totalParts).toBe(3);

      const savedPartsInSqlite = vnCoord1.db.getUploadedParts(
        interruptedJob.localJobId,
      );
      expect(savedPartsInSqlite.map((p) => p.partNumber)).toEqual([1, 2]);

      const tempZipOnVnDisk = interruptedJob.tempZipPath!;
      expect(existsSync(tempZipOnVnDisk)).toBe(true);

      // Simulate sudden crash while job was in UPLOADING state
      vnCoord1.db.updateJobStatus(interruptedJob.localJobId, 'UPLOADING');
      await vnCoord1.shutdown();

      // 6. Network recovers & Vietnam Staff reopens Desktop App -> Resumes strictly from Part #3!
      r2.simulateNetworkOutageOnPart = null;
      const part1PutsBeforeRestart =
        r2.partPutAttempts.get(`${r2UploadId}:1`) ?? 0;
      const part2PutsBeforeRestart =
        r2.partPutAttempts.get(`${r2UploadId}:2`) ?? 0;

      const vnCoord2 = new DesktopTransferCoordinator({
        dataDir: vnDataDir,
        defaultWatchDir: vnOutboxDir,
        stabilityWindowMs: 350,
        retryBaseDelayMs: 10,
        fetchImpl: unifiedFetch,
        enableWebSocket: false,
      });
      activeVnCoord = vnCoord2;
      await vnCoord2.initialize();

      // Wait for full transatlantic pipeline completion:
      // Part #3 uploads -> R2 stitches -> DO sends NEW_FILE_AVAILABLE -> US Chrome downloads & verifies SHA-256 ->
      // US Chrome extracts to D:\Shop -> US sends ACK COMPLETED -> DO sends COMPLETED to VN -> VN deletes temp ZIP!
      await waitFor(() => {
        const job = vnCoord2.db.getJobById(interruptedJob.localJobId);
        return (
          job?.localStatus === 'COMPLETED' && job.tempCleaned === true
        );
      }, 20_000);

      // Verify Parts #1 and #2 were NEVER re-uploaded!
      expect(r2.partPutAttempts.get(`${r2UploadId}:1`)).toBe(
        part1PutsBeforeRestart,
      );
      expect(r2.partPutAttempts.get(`${r2UploadId}:2`)).toBe(
        part2PutsBeforeRestart,
      );

      // Verify Vietnam temporary ZIP file was automatically cleaned up!
      expect(existsSync(tempZipOnVnDisk)).toBe(false);

      // Verify US Remote Machine `D:\Shop\Ao_Khoac_Mua_Dong_US_99` has 100% byte-identical extracted files!
      const usExtractedImg1 = await readFile(
        join(usShopDir, 'Ao_Khoac_Mua_Dong_US_99', 'gallery', 'hero_raw_1.bin'),
      );
      const usExtractedImg2 = await readFile(
        join(usShopDir, 'Ao_Khoac_Mua_Dong_US_99', 'gallery', 'hero_raw_2.bin'),
      );
      const usExtractedSpec = await readFile(
        join(usShopDir, 'Ao_Khoac_Mua_Dong_US_99', 'listing.json'),
        'utf8',
      );

      expect(Buffer.compare(usExtractedImg1, img1Bytes)).toBe(0);
      expect(Buffer.compare(usExtractedImg2, img2Bytes)).toBe(0);
      expect(usExtractedSpec).toBe(specJson);

      // Verify Admin Dashboard live state shows COMPLETED
      await adminCtrl.refreshAllData();
      expect(
        adminCtrl
          .getSnapshot()
          .transfers.find((t) => t.id === interruptedJob.remoteTransferId)
          ?.status,
      ).toBe('COMPLETED');

      await vnCoord2.shutdown();
    } finally {
      clearInterval(pumpTimer);
      usReceiver.shutdown();
      adminCtrl.shutdown();
    }
  });

  it('E2E Scenario 2: Blocks End-to-End ZIP-Slip & Polyglot Archive Attacks with zero files written to D:\\Shop and alerts Admin Audit Trail', async () => {
    const adminCtrl = new AdminDashboardController({
      storage: new MemoryKv(),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
    });
    await adminCtrl.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
    });

    const loginRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'AdminMasterPassword!2026',
        }),
      },
      env,
    );
    const adminJwt = (
      (await loginRes.json()) as { data: { accessToken: string } }
    ).data.accessToken;

    const vnFp = 'vn-e2e-security-test-machine-00001';
    const regVn = await backendApp.request(
      'http://control.local/api/devices/register',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceName: 'PC-Security-Probe',
          deviceType: 'UPLOADER_VN',
          machineFingerprint: vnFp,
        }),
      },
      env,
    );
    const vnDevId = (
      (await regVn.json()) as { data: { device: { id: string } } }
    ).data.device.id;

    const { sink: usDiskSink } = createDiskShopSink(usShopDir, 0);
    const usReceiver = new ReceiverEngine({
      storage: new MemoryKv(),
      extractor: createSinkExtractorAdapter(() => usDiskSink),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
      retryBaseDelayMs: 10,
      pollIntervalMs: 60_000,
    });
    const usSnap = await usReceiver.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
      deviceName: 'US-Chrome-Security-Gate',
    });

    await adminCtrl.refreshAllData();
    await adminCtrl.setDeviceApproval(vnDevId, true);
    await adminCtrl.setDeviceApproval(usSnap.registeredDevice!.id, true);
    await usReceiver.refreshSessionAndApproval();
    usReceiver.setDirectoryAccessState({ granted: true, label: 'D:\\Shop' });

    try {
      // Craft Attack #1 (Traversal `../../`) & Attack #2 (Polyglot Central vs Local Header Spoof)
      const attacks = [
        {
          name: 'Poisoned_Pack_Traversal',
          bytes: craftRawZipArchive([
            {
              localName: 'NormalFolder/readme.txt',
              content: new TextEncoder().encode('decoy'),
            },
            {
              localName: '../../Windows/System32/hijack.dll',
              content: new TextEncoder().encode('exploit-1'),
            },
          ]),
        },
        {
          name: 'Poisoned_Pack_Polyglot',
          bytes: craftRawZipArchive([
            {
              localName: '..\\Startup\\autorun.vbs',
              centralName: 'SafeFolder/harmless.txt',
              content: new TextEncoder().encode('exploit-2'),
            },
          ]),
        },
      ];

      for (const atk of attacks) {
        const sha256 = createHash('sha256').update(atk.bytes).digest('hex');
        const initRes = await backendApp.request(
          'http://control.local/api/transfers/init',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminJwt}`,
              [HEADER_DEVICE_ID]: vnDevId,
              [HEADER_MACHINE_FINGERPRINT]: vnFp,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              originalName: atk.name,
              isFolderZipped: true,
              fileSizeBytes: atk.bytes.byteLength,
              sha256Hash: sha256,
              forceDuplicate: true,
            }),
          },
          env,
        );
        const initData = (
          (await initRes.json()) as {
            data: {
              transferId: string;
              storedObjectKey: string;
              r2UploadId: string;
            };
          }
        ).data;

        r2.objects.set(initData.storedObjectKey, Buffer.from(atk.bytes));
        // Seed matching part into stitching map so `/complete` succeeds realistically
        const partEtag = createHash('md5').update(atk.bytes).digest('hex');
        r2.multipartChunks.set(
          initData.r2UploadId,
          new Map([[1, { etag: partEtag, data: Buffer.from(atk.bytes) }]]),
        );

        await backendApp.request(
          `http://control.local/api/transfers/${initData.transferId}/complete`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminJwt}`,
              [HEADER_DEVICE_ID]: vnDevId,
              [HEADER_MACHINE_FINGERPRINT]: vnFp,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              parts: [
                {
                  partNumber: 1,
                  etag: partEtag,
                  sizeBytes: atk.bytes.byteLength,
                },
              ],
            }),
          },
          env,
        );
      }

      await usReceiver.pollPendingQueueFromServer();

      await waitFor(() => {
        const failed = usReceiver
          .getSnapshot()
          .items.filter((i) => i.stage === 'FAILED');
        return failed.length === 2;
      }, 10_000);

      // 1. Zero files or folders were written inside or outside D:\Shop!
      expect(await readdir(usShopDir)).toHaveLength(0);
      expect(existsSync(join(tempRoot, 'Startup', 'autorun.vbs'))).toBe(false);

      // 2. Admin Dashboard flags both under Error Filter & Security Audit Logs
      await adminCtrl.refreshAllData();
      await adminCtrl.setTransferFilters({ onlyErrors: true });
      const failedTransfers = adminCtrl.getSnapshot().transfers;
      expect(failedTransfers).toHaveLength(2);
      expect(
        failedTransfers.every((t) => t.errorCode === 'ZIP_SLIP_BLOCKED'),
      ).toBe(true);

      await adminCtrl.setAuditFilters({ action: 'SECURITY_ZIP_SLIP_BLOCKED' });
      expect(adminCtrl.getSnapshot().auditLogs).toHaveLength(2);
    } finally {
      usReceiver.shutdown();
      adminCtrl.shutdown();
    }
  });

  it('E2E Scenario 3: 50-Staff Concurrent Burst Simulation (50 Vietnam Staff transmit simultaneously -> 1 US Machine D:\\Shop extracts 50/50 under 2-DL / 1-Extract Traffic Shaping)', async () => {
    const adminCtrl = new AdminDashboardController({
      storage: new MemoryKv(),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
    });
    await adminCtrl.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
    });

    const adminAuthRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'AdminMasterPassword!2026',
        }),
      },
      env,
    );
    const adminJwt = (
      (await adminAuthRes.json()) as { data: { accessToken: string } }
    ).data.accessToken;

    // 1. Register & approve US Chrome Receiver
    const { sink: usDiskSink, getMaxConcurrentWriters } = createDiskShopSink(
      usShopDir,
      2,
    );
    const usReceiver = new ReceiverEngine({
      storage: new MemoryKv(),
      extractor: createSinkExtractorAdapter(() => usDiskSink),
      fetchImpl: unifiedFetch,
      enableWebSocket: false,
      retryBaseDelayMs: 10,
      pollIntervalMs: 60_000,
    });
    const usSnap = await usReceiver.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminMasterPassword!2026',
      deviceName: 'US-Chrome-50Staff-Target',
    });
    await adminCtrl.refreshAllData();
    await adminCtrl.setDeviceApproval(usSnap.registeredDevice!.id, true);
    await usReceiver.refreshSessionAndApproval();

    // 2. Provision all 50 Vietnam Staff accounts & 50 approved Vietnam PCs!
    interface StaffActor {
      index: number;
      username: string;
      token: string;
      deviceId: string;
      fingerprint: string;
    }

    const staffActors: StaffActor[] = [];
    for (let i = 1; i <= 50; i++) {
      const num = String(i).padStart(2, '0');
      const username = `staff_vn_${num}`;
      await adminCtrl.createUser({
        username,
        fullName: `Nhân Viên VN #${num}`,
        password: 'Staff50Pass!2026',
        role: 'STAFF',
      });

      const loginStaff = await backendApp.request(
        'http://control.local/api/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'Staff50Pass!2026' }),
        },
        env,
      );
      const token = (
        (await loginStaff.json()) as { data: { accessToken: string } }
      ).data.accessToken;

      const fingerprint = `vn-pc-50scale-fingerprint-${num}-abcdef123456`;
      const regDev = await backendApp.request(
        'http://control.local/api/devices/register',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            deviceName: `PC-VN-${num}`,
            deviceType: 'UPLOADER_VN',
            machineFingerprint: fingerprint,
          }),
        },
        env,
      );
      const deviceId = (
        (await regDev.json()) as { data: { device: { id: string } } }
      ).data.device.id;

      await adminCtrl.setDeviceApproval(deviceId, true);
      staffActors.push({ index: i, username, token, deviceId, fingerprint });
    }

    try {
      // 3. All 50 Vietnam Staff simultaneously upload 50 distinct product ZIP packages (`Promise.all`)!
      await Promise.all(
        staffActors.map(async (actor) => {
          const num = String(actor.index).padStart(2, '0');
          const folderName = `SKU_VN50_${num}`;
          const zipBytes = zipSync({
            [`${folderName}/manifest.txt`]: new TextEncoder().encode(
              `Uploaded by ${actor.username}`,
            ),
            [`${folderName}/photo.bin`]: new Uint8Array(randomBytes(4 * 1024)),
          });
          const sha256Hash = createHash('sha256')
            .update(zipBytes)
            .digest('hex');

          const initRes = await unifiedFetch(
            'http://control.local/api/transfers/init',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${actor.token}`,
                [HEADER_DEVICE_ID]: actor.deviceId,
                [HEADER_MACHINE_FINGERPRINT]: actor.fingerprint,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                originalName: folderName,
                isFolderZipped: true,
                fileSizeBytes: zipBytes.byteLength,
                sha256Hash,
              }),
            },
          );
          expect(initRes.status).toBe(201);
          const initData = (
            (await initRes.json()) as { data: { transferId: string } }
          ).data;

          const presignRes = await unifiedFetch(
            `http://control.local/api/transfers/${initData.transferId}/presign-parts`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${actor.token}`,
                [HEADER_DEVICE_ID]: actor.deviceId,
                [HEADER_MACHINE_FINGERPRINT]: actor.fingerprint,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ partNumbers: [1] }),
            },
          );
          const presignData = (
            (await presignRes.json()) as {
              data: { parts: Array<{ uploadUrl: string }> };
            }
          ).data;

          // Direct Data Plane PUT to R2
          const putRes = await unifiedFetch(presignData.parts[0]!.uploadUrl, {
            method: 'PUT',
            body: zipBytes,
          });
          expect(putRes.status).toBe(200);
          const etag = (putRes.headers.get('ETag') ?? '').replace(
            /^"+|"+$/g,
            '',
          );

          const completeRes = await unifiedFetch(
            `http://control.local/api/transfers/${initData.transferId}/complete`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${actor.token}`,
                [HEADER_DEVICE_ID]: actor.deviceId,
                [HEADER_MACHINE_FINGERPRINT]: actor.fingerprint,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                parts: [
                  {
                    partNumber: 1,
                    etag,
                    sizeBytes: zipBytes.byteLength,
                  },
                ],
              }),
            },
          );
          expect(completeRes.status).toBe(200);
        }),
      );

      // 4. US Chrome Receiver pulls the 50-item burst queue and drains all 50 archives into D:\Shop!
      usReceiver.setDirectoryAccessState({ granted: true, label: 'D:\\Shop' });
      await usReceiver.pollPendingQueueFromServer();

      await waitFor(() => {
        const completed = usReceiver
          .getSnapshot()
          .items.filter((i) => i.stage === 'COMPLETED');
        return completed.length === 50;
      }, 40_000);

      const finalReceiverSnap = usReceiver.getSnapshot();

      // Traffic Shaping Invariants under 50x Simultaneous Burst:
      // - Max 2 parallel R2 downloads!
      expect(finalReceiverSnap.peakConcurrentDownloadsObserved).toBeLessThanOrEqual(2);
      expect(r2.maxConcurrentDownloadsAtR2).toBeLessThanOrEqual(2);
      expect(r2.maxConcurrentDownloadsAtR2).toBe(2);

      // - Strictly 1 sequential extraction & disk writer!
      expect(finalReceiverSnap.peakConcurrentExtractionsObserved).toBe(1);
      expect(getMaxConcurrentWriters()).toBe(1);

      // All 50 folders exist intact inside D:\Shop!
      const shopEntries = await readdir(usShopDir);
      expect(shopEntries).toHaveLength(50);

      const sampleManifest = await readFile(
        join(usShopDir, 'SKU_VN50_50', 'manifest.txt'),
        'utf8',
      );
      expect(sampleManifest).toBe('Uploaded by staff_vn_50');

      // Admin Dashboard confirms all 50 transfers are COMPLETED in D1!
      await adminCtrl.refreshAllData();
      const adminSnap = adminCtrl.getSnapshot();
      expect(adminSnap.transfersTotal).toBe(50);
      expect(
        adminSnap.transfers.filter((t) => t.status === 'COMPLETED'),
      ).toHaveLength(50);
      expect(adminJwt).toBeTruthy();
    } finally {
      usReceiver.shutdown();
      adminCtrl.shutdown();
    }
  });
});
