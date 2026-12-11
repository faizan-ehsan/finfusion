import { createHash, createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { loadPaymentsEnv } from '../config/env.js';

/**
 * A minimal S3 client, speaking AWS Signature V4 against MinIO (M03 §9).
 *
 * ## Why not the AWS SDK
 *
 * `@aws-sdk/client-s3` pulls in a large dependency tree for three verbs. In a
 * service that renders users' financial records, every transitive dependency is
 * supply-chain surface, and the surface here would be enormous relative to what
 * is used. SigV4 is a well-specified algorithm and `node:crypto` already has
 * every primitive it needs; what follows is the whole of it.
 *
 * The trade-off is real and worth stating: no retries with jitter, no multipart,
 * no streaming, no credential-provider chain. A receipt is a few kilobytes
 * written once, so none of those apply — but the day this is used for anything
 * larger, the SDK becomes the right answer.
 */
export interface PutResult {
  key: string;
  etag: string | null;
  bytes: number;
}

const UNSIGNED = 'UNSIGNED-PAYLOAD';

@Injectable()
export class S3Client {
  private readonly env = loadPaymentsEnv();
  private ensured = false;

  private get endpoint(): string {
    return this.env.S3_ENDPOINT.replace(/\/$/, '');
  }

  private get bucket(): string {
    return this.env.S3_BUCKET;
  }

  /**
   * Creates the bucket if it is not there yet.
   *
   * Called lazily rather than at boot: the service must start and serve traffic
   * even when object storage is down. Receipts are asynchronous by design
   * (M03 §13), so an unreachable MinIO delays a PDF — it must never stop someone
   * sending money.
   */
  async ensureBucket(): Promise<void> {
    if (this.ensured) return;
    const head = await this.send('HEAD', '', undefined);
    if (head.status === 200 || head.status === 403) {
      this.ensured = true;
      return;
    }
    const made = await this.send('PUT', '', Buffer.alloc(0));
    // 409 BucketAlreadyOwnedByYou — another instance won the race, which is fine.
    if (made.status >= 400 && made.status !== 409) {
      throw new Error(`could not create bucket ${this.bucket}: ${made.status} ${made.body}`);
    }
    this.ensured = true;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<PutResult> {
    await this.ensureBucket();
    const res = await this.send('PUT', key, body, contentType);
    if (res.status >= 400) {
      throw new Error(`S3 PUT ${key} failed: ${res.status} ${res.body}`);
    }
    return { key, etag: res.etag, bytes: body.length };
  }

  /** Returns null for a key that is not there, rather than throwing. */
  async get(key: string): Promise<Buffer | null> {
    const res = await this.send('GET', key, undefined);
    if (res.status === 404) return null;
    if (res.status >= 400) throw new Error(`S3 GET ${key} failed: ${res.status} ${res.body}`);
    return res.buffer;
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.send('HEAD', key, undefined);
    return res.status === 200;
  }

  /** True when the store answers at all — used by the readiness probe. */
  async healthy(): Promise<boolean> {
    try {
      const res = await this.send('HEAD', '', undefined);
      return res.status < 500;
    } catch {
      return false;
    }
  }

  // --- Signature V4 ----------------------------------------------------------

  private async send(
    method: 'GET' | 'PUT' | 'HEAD',
    key: string,
    body: Buffer | undefined,
    contentType?: string,
  ): Promise<{ status: number; body: string; buffer: Buffer; etag: string | null }> {
    const url = new URL(`${this.endpoint}/${this.bucket}${key ? `/${encodeKey(key)}` : ''}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20260803T051500Z
    const dateStamp = amzDate.slice(0, 8);

    // Hashing the body rather than sending UNSIGNED-PAYLOAD: it costs
    // microseconds for a few kilobytes and means a corrupted upload is rejected
    // by the store rather than silently stored.
    const payloadHash = body ? sha256Hex(body) : sha256Hex(Buffer.alloc(0));

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) headers['content-type'] = contentType;

    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]}\n`).join('');
    const signedHeaders = signedHeaderNames.join(';');

    const canonicalRequest = [
      method,
      url.pathname,
      '', // no query strings are used here
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.env.S3_REGION}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
    ].join('\n');

    const signature = hmac(this.signingKey(dateStamp), stringToSign).toString('hex');
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.env.S3_ACCESS_KEY}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(url, {
      method,
      headers,
      ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      signal: AbortSignal.timeout(this.env.S3_TIMEOUT_MS),
    });

    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      // Only decoded for error reporting — a PDF is not text.
      body: res.status >= 400 ? buffer.toString('utf8').slice(0, 500) : '',
      buffer,
      etag: res.headers.get('etag'),
    };
  }

  /**
   * The four-step derived key. Recomputed per request rather than cached: the
   * date is part of it, so a cached key silently stops working at midnight UTC
   * — a bug that only appears in production, once, at the worst hour.
   */
  private signingKey(dateStamp: string): Buffer {
    const kDate = hmac(Buffer.from(`AWS4${this.env.S3_SECRET_KEY}`, 'utf8'), dateStamp);
    const kRegion = hmac(kDate, this.env.S3_REGION);
    const kService = hmac(kRegion, 's3');
    return hmac(kService, 'aws4_request');
  }
}

function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Percent-encodes a key path segment by segment.
 *
 * `encodeURIComponent` would escape the slashes that give the key its folder
 * structure, and the signature is computed over the *encoded* path — so getting
 * this wrong produces a signature mismatch rather than a wrong path, which is a
 * much more confusing error.
 */
function encodeKey(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) =>
      `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    ))
    .join('/');
}

export { UNSIGNED };
