import { createHash, createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { loadEngagementEnv } from '../config/env.js';

/**
 * Agent documents and generated statements in object storage (M07): AWS
 * Signature V4 against MinIO, three verbs, no SDK — the payments and merchant
 * services' client (`storage/s3.client.ts` in payments explains the choice),
 * pointed at this service's configuration.
 *
 * A document is a few megabytes at most, written once and read by its owner and
 * a reviewer; none of the SDK's multipart or streaming would be used.
 */
@Injectable()
export class S3Client {
  private readonly env = loadEngagementEnv();
  private ensured = false;

  private get endpoint(): string {
    return this.env.S3_ENDPOINT.replace(/\/$/, '');
  }

  private get bucket(): string {
    return this.env.S3_BUCKET;
  }

  /** Lazily, so the service starts and serves payments with object storage down. */
  async ensureBucket(): Promise<void> {
    if (this.ensured) return;
    const head = await this.send('HEAD', '', undefined);
    if (head.status === 200 || head.status === 403) {
      this.ensured = true;
      return;
    }
    const made = await this.send('PUT', '', Buffer.alloc(0));
    if (made.status >= 400 && made.status !== 409) {
      throw new Error(`could not create bucket ${this.bucket}: ${made.status} ${made.body}`);
    }
    this.ensured = true;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    const res = await this.send('PUT', key, body, contentType);
    if (res.status >= 400) throw new Error(`S3 PUT ${key} failed: ${res.status} ${res.body}`);
  }

  /** Null for a key that is not there, rather than throwing. */
  async get(key: string): Promise<Buffer | null> {
    const res = await this.send('GET', key, undefined);
    if (res.status === 404) return null;
    if (res.status >= 400) throw new Error(`S3 GET ${key} failed: ${res.status} ${res.body}`);
    return res.buffer;
  }

  private async send(
    method: 'GET' | 'PUT' | 'HEAD',
    key: string,
    body: Buffer | undefined,
    contentType?: string,
  ): Promise<{ status: number; body: string; buffer: Buffer }> {
    const url = new URL(`${this.endpoint}/${this.bucket}${key ? `/${encodeKey(key)}` : ''}`);
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) headers['content-type'] = contentType;
    const names = Object.keys(headers).sort();
    const canonicalRequest = [method, url.pathname, '', names.map((h) => `${h}:${headers[h]}\n`).join(''), names.join(';'), payloadHash].join('\n');
    const scope = `${dateStamp}/${this.env.S3_REGION}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n');
    const signature = hmac(this.signingKey(dateStamp), stringToSign).toString('hex');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.env.S3_ACCESS_KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;

    const res = await fetch(url, {
      method,
      headers,
      ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
      signal: AbortSignal.timeout(this.env.S3_TIMEOUT_MS),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: res.status >= 400 ? buffer.toString('utf8').slice(0, 500) : '', buffer };
  }

  /** Recomputed per request: the date is part of the key. */
  private signingKey(dateStamp: string): Buffer {
    const kDate = hmac(Buffer.from(`AWS4${this.env.S3_SECRET_KEY}`, 'utf8'), dateStamp);
    return hmac(hmac(hmac(kDate, this.env.S3_REGION), 's3'), 'aws4_request');
  }
}

function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Segment by segment: the signature is over the encoded path, slashes intact. */
function encodeKey(key: string): string {
  return key
    .split('/')
    .map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}
