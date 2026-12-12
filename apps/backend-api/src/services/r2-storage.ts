import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  PRESIGNED_URL_EXPIRES_SECONDS,
  type CompletedPartDto,
  type PresignedPartUrlDto,
} from '@autofile/shared';
import type { Env } from '../types.js';
import { AppHttpError } from '../utils/http.js';

export interface R2StorageProvider {
  createMultipartUpload(params: {
    objectKey: string;
    contentType?: string;
  }): Promise<{ uploadId: string }>;

  presignUploadParts(params: {
    objectKey: string;
    uploadId: string;
    partNumbers: number[];
    expiresInSeconds?: number;
  }): Promise<PresignedPartUrlDto[]>;

  completeMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
    parts: CompletedPartDto[];
  }): Promise<{ etag: string | null }>;

  abortMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
  }): Promise<void>;

  presignDownloadUrl(params: {
    objectKey: string;
    downloadFileName: string;
    expiresInSeconds?: number;
  }): Promise<{ downloadUrl: string; expiresInSeconds: number }>;
}

export interface CloudflareR2Config {
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  s3Client?: S3Client;
}

/**
 * Production Cloudflare R2 S3-compatible Data Plane Orchestrator.
 * - `presignUploadParts` & `presignDownloadUrl` run AWS Signature V4 signing locally in Worker memory
 *   (zero network roundtrip, zero binary proxy through Workers).
 * - `createMultipartUpload`, `completeMultipartUpload`, and `abortMultipartUpload` exchange tiny XML
 *   control payloads with R2's S3 API endpoint.
 */
export class CloudflareR2S3Storage implements R2StorageProvider {
  private readonly client: S3Client;
  private readonly bucketName: string;

  constructor(config: CloudflareR2Config) {
    this.bucketName = config.bucketName;
    this.client =
      config.s3Client ??
      new S3Client({
        region: 'auto',
        endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
        // Mandatory for Cloudflare R2: wildcard TLS cert covers `*.r2.cloudflarestorage.com` (1 level),
        // so path-style `https://<accountId>.r2.cloudflarestorage.com/<bucket>/<key>` avoids SSL mismatch in Chrome.
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      });
  }

  async createMultipartUpload(params: {
    objectKey: string;
    contentType?: string;
  }): Promise<{ uploadId: string }> {
    const command = new CreateMultipartUploadCommand({
      Bucket: this.bucketName,
      Key: params.objectKey,
      ContentType: params.contentType ?? 'application/octet-stream',
    });

    const response = await this.client.send(command);
    if (!response.UploadId) {
      throw new AppHttpError(
        502,
        'R2_MULTIPART_INIT_FAILED',
        'Cloudflare R2 did not return a Multipart UploadId.',
      );
    }

    return { uploadId: response.UploadId };
  }

  async presignUploadParts(params: {
    objectKey: string;
    uploadId: string;
    partNumbers: number[];
    expiresInSeconds?: number;
  }): Promise<PresignedPartUrlDto[]> {
    const expiresIn = params.expiresInSeconds ?? PRESIGNED_URL_EXPIRES_SECONDS;

    const signedParts = await Promise.all(
      params.partNumbers.map(async (partNumber) => {
        const command = new UploadPartCommand({
          Bucket: this.bucketName,
          Key: params.objectKey,
          UploadId: params.uploadId,
          PartNumber: partNumber,
        });

        const uploadUrl = await getSignedUrl(this.client, command, { expiresIn });
        return {
          partNumber,
          uploadUrl,
          expiresInSeconds: expiresIn,
        };
      }),
    );

    return signedParts;
  }

  async completeMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
    parts: CompletedPartDto[];
  }): Promise<{ etag: string | null }> {
    const sortedParts = [...params.parts].sort((a, b) => a.partNumber - b.partNumber);

    const command = new CompleteMultipartUploadCommand({
      Bucket: this.bucketName,
      Key: params.objectKey,
      UploadId: params.uploadId,
      MultipartUpload: {
        Parts: sortedParts.map((part) => ({
          PartNumber: part.partNumber,
          ETag: normalizeS3Etag(part.etag),
        })),
      },
    });

    const response = await this.client.send(command);
    return { etag: response.ETag ?? null };
  }

  async abortMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
  }): Promise<void> {
    const command = new AbortMultipartUploadCommand({
      Bucket: this.bucketName,
      Key: params.objectKey,
      UploadId: params.uploadId,
    });
    await this.client.send(command);
  }

  async presignDownloadUrl(params: {
    objectKey: string;
    downloadFileName: string;
    expiresInSeconds?: number;
  }): Promise<{ downloadUrl: string; expiresInSeconds: number }> {
    const expiresIn = params.expiresInSeconds ?? PRESIGNED_URL_EXPIRES_SECONDS;
    const safeDispositionName = params.downloadFileName.replace(/["\\\r\n]/g, '_');

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: params.objectKey,
      ResponseContentDisposition: `attachment; filename="${safeDispositionName}"`,
    });

    const downloadUrl = await getSignedUrl(this.client, command, { expiresIn });
    return {
      downloadUrl,
      expiresInSeconds: expiresIn,
    };
  }
}

/**
 * S3 / Cloudflare R2 CompleteMultipartUpload requires ETag strings wrapped in double quotes.
 */
export function normalizeS3Etag(rawEtag: string): string {
  const trimmed = rawEtag.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

function isPlaceholderSecret(val: string | undefined): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('YOUR_') ||
    trimmed.startsWith('replace-with-')
  );
}

/**
 * Resolves the active R2StorageProvider from Worker environment bindings or explicit dependency override.
 */
export function resolveR2Storage(
  env: Env,
  override?: R2StorageProvider,
): R2StorageProvider {
  if (override) {
    return override;
  }

  if (
    isPlaceholderSecret(env.R2_ACCOUNT_ID) ||
    isPlaceholderSecret(env.R2_ACCESS_KEY_ID) ||
    isPlaceholderSecret(env.R2_SECRET_ACCESS_KEY) ||
    !env.R2_BUCKET_NAME
  ) {
    throw new AppHttpError(
      503,
      'R2_CREDENTIALS_NOT_CONFIGURED',
      'Cloudflare R2 S3 API credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) are not configured in environment secrets.',
    );
  }

  return new CloudflareR2S3Storage({
    accountId: env.R2_ACCOUNT_ID!.trim(),
    bucketName: env.R2_BUCKET_NAME.trim(),
    accessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
  });
}
