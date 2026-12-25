// Private object storage for report files, in the same bucket as media but
// under <account_id>/reports/<report id>.<csv|pdf|xlsx>, outside the media buckets: report
// files are never listed in the media library, never served by the media proxy
// and do not count toward the plan's storage (they expire after 30 days).
// Only the report download route reads them, after its own checks.

import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand,
  PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { XLSX_CONTENT_TYPE } from './report-download';
import { isReportFormat } from './report-kinds';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^([0-9a-f-]{36})\/reports\/([0-9a-f-]{36})\.(csv|pdf|xlsx)$/;

export type ReportFileFormat = 'csv' | 'pdf' | 'xlsx';

/** The download content type of a report file. */
export function reportContentType(format: ReportFileFormat): string {
  return format === 'pdf' ? 'application/pdf' : format === 'xlsx' ? XLSX_CONTENT_TYPE : 'text/csv; charset=utf-8';
}

let client: S3Client | undefined;
function s3(): S3Client {
  for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
    if (!process.env[name]) throw new Error(`Missing required configuration: ${name}`);
  client ??= new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'auto',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID!, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY! },
  });
  return client;
}

/** The deterministic key of a report file; its extension matches report_runs.format (checked in SQL too). */
export function reportObjectKey(accountId: string, reportId: string, format: ReportFileFormat = 'csv'): string {
  if (!UUID.test(accountId) || !UUID.test(reportId) || !isReportFormat(format)) throw new Error('Invalid report identity');
  return `${accountId.toLowerCase()}/reports/${reportId.toLowerCase()}.${format}`;
}

/** A stored key must belong to this workspace; anything else is refused. */
function assertOwnKey(accountId: string, key: string): ReportFileFormat {
  const match = KEY.exec(key);
  if (!match || match[1] !== accountId.toLowerCase()) throw new Error('Report file belongs to another workspace');
  return match[3] as ReportFileFormat;
}

/** Writes (or, on a retried job, overwrites) the report file. */
export async function putReportFile(accountId: string, key: string, body: Uint8Array): Promise<void> {
  const format = assertOwnKey(accountId, key);
  await s3().send(new PutObjectCommand({
    Bucket: process.env.S3_BUCKET, Key: key, Body: body, ContentType: reportContentType(format),
  }));
}

/** S3 parts other than the last must be at least 5 MiB; 8 MiB keeps memory bounded per file. */
export const REPORT_PART_BYTES = 8 * 1024 * 1024;

export interface ReportFileSink {
  write(chunk: Uint8Array): Promise<void>;
  /** Completes the object; returns its size in bytes. */
  finish(): Promise<number>;
  /** Discards everything written (best effort). */
  abort(): Promise<void>;
}

/**
 * Streams a large report file as a multipart upload, at most one part in memory (as s3ExportSink in
 * src/lib/account/export.ts). Nothing is visible under the key until finish(); a retried job overwrites it.
 */
export function reportFileSink(accountId: string, key: string): ReportFileSink {
  const contentType = reportContentType(assertOwnKey(accountId, key));
  const bucket = process.env.S3_BUCKET;
  let uploadId: string | undefined;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  const parts: { ETag: string | undefined; PartNumber: number }[] = [];
  const flush = async () => {
    if (!uploadId) {
      uploadId = (await s3().send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }))).UploadId;
      if (!uploadId) throw new Error('Report upload could not start');
    }
    const body = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    const partNumber = parts.length + 1;
    const uploaded = await s3().send(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body }));
    parts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
  };
  return {
    async write(chunk) {
      if (!chunk.byteLength) return;
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      total += chunk.byteLength;
      if (pendingBytes >= REPORT_PART_BYTES) await flush();
    },
    async finish() {
      if (pendingBytes > 0 || parts.length === 0) await flush();
      await s3().send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
      return total;
    },
    async abort() {
      pending = [];
      if (uploadId) await s3().send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })).catch(() => undefined);
    },
  };
}

export async function getReportFile(accountId: string, key: string): Promise<ReadableStream<Uint8Array>> {
  assertOwnKey(accountId, key);
  const object = await s3().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
  if (!object.Body) throw new Error('Report file is empty');
  return object.Body.transformToWebStream() as ReadableStream<Uint8Array>;
}

/** Deleting a missing object succeeds (S3 semantics), so the sweep can repeat safely. */
export async function deleteReportFile(accountId: string, key: string): Promise<void> {
  assertOwnKey(accountId, key);
  await s3().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
}
