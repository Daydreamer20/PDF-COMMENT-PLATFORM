import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

const storageTracer = trace.getTracer("foliosync.storage");
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface StoredObjectMeta {
  storageKey: string;
  sha256: string;
  byteSize: number;
}

export interface IObjectStore {
  readonly driver: "railway-bucket" | "railway-volume" | "fs" | "memory";
  putPdf(bytes: Buffer): Promise<StoredObjectMeta>;
  getBytes(storageKey: string): Promise<Buffer>;
  getRange(storageKey: string, start: number, end: number): Promise<{ chunk: Buffer; totalSize: number }>;
  getSize(storageKey: string): Promise<number>;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986Path(rawPath: string): string {
  return rawPath
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

/**
 * Zero-AWS-SDK native client for Railway Storage Buckets (https://t3.storageapi.dev).
 * Uses Node.js native fetch + RFC SigV4 signing with virtual-hosted-style URLs
 * as required by Railway Storage Buckets, instrumented with OpenTelemetry CLIENT spans.
 */
export class RailwayBucketStore implements IObjectStore {
  readonly driver = "railway-bucket" as const;
  private readonly bucket: string;
  private readonly endpoint: URL;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly urlStyle: "virtual-hosted" | "path";
  private readonly prefix: string;

  constructor(config: {
    bucket: string;
    endpoint: string;
    region?: string;
    accessKeyId: string;
    secretAccessKey: string;
    urlStyle?: "virtual-hosted" | "path";
    prefix?: string;
  }) {
    this.bucket = config.bucket;
    this.endpoint = new URL(config.endpoint);
    this.region = config.region || "auto";
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.urlStyle = config.urlStyle ?? "virtual-hosted";
    this.prefix = (config.prefix ?? "pdfs").replace(/^\/+|\/+$/g, "");
  }

  private objectKey(storageKey: string): string {
    const safe = storageKey.replace(/[^a-zA-Z0-9._-]/g, "_");
    return this.prefix ? `${this.prefix}/${safe}` : safe;
  }

  buildObjectUrl(key: string): { url: URL; hostHeader: string; canonicalUri: string } {
    const encodedKey = encodeRfc3986Path(key);
    const url = new URL(this.endpoint.toString());

    if (this.urlStyle === "path") {
      url.pathname = `/${encodeURIComponent(this.bucket)}/${encodedKey}`;
    } else {
      if (!url.hostname.startsWith(`${this.bucket}.`)) {
        url.hostname = `${this.bucket}.${url.hostname}`;
      }
      url.pathname = `/${encodedKey}`;
    }

    return {
      url,
      hostHeader: url.host,
      canonicalUri: url.pathname,
    };
  }

  private signRequest(input: {
    method: "HEAD" | "GET" | "PUT";
    key: string;
    body?: Buffer;
    extraHeaders?: Record<string, string>;
  }): { url: string; headers: Record<string, string> } {
    const { url, hostHeader, canonicalUri } = this.buildObjectUrl(input.key);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = input.body ? sha256Hex(input.body) : EMPTY_SHA256;

    const canonicalHeaders =
      `host:${hostHeader}\n` +
      `x-amz-content-sha256:${payloadHash}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

    const canonicalRequest = [
      input.method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = crypto
      .createHmac("sha256", kSigning)
      .update(stringToSign, "utf8")
      .digest("hex");

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
      url: url.toString(),
      headers: {
        ...(input.extraHeaders ?? {}),
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        Authorization: authorization,
      },
    };
  }

  private async tracedFetch(
    spanName: string,
    method: "HEAD" | "GET" | "PUT",
    key: string,
    options?: { body?: Buffer; extraHeaders?: Record<string, string> }
  ): Promise<Response> {
    return storageTracer.startActiveSpan(
      spanName,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "storage.system": "railway-bucket",
          "storage.bucket": this.bucket,
          "server.address": this.endpoint.hostname,
          "http.request.method": method,
        },
      },
      async (span) => {
        try {
          const signed = this.signRequest({
            method,
            key,
            body: options?.body,
            extraHeaders: options?.extraHeaders,
          });
          const res = await fetch(signed.url, {
            method,
            headers: signed.headers,
            body: options?.body ? new Uint8Array(options.body) : undefined,
          });
          span.setAttribute("http.response.status_code", res.status);
          if (!res.ok && res.status !== 404) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${res.status}` });
          }
          return res;
        } catch (err) {
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
          throw err;
        } finally {
          span.end();
        }
      }
    );
  }

  async putPdf(bytes: Buffer): Promise<StoredObjectMeta> {
    const sha256 = sha256Hex(bytes);
    const storageKey = `${sha256}.pdf`;
    const key = this.objectKey(storageKey);

    // Content-addressed deduplication: skip PUT if blob already exists
    const head = await this.tracedFetch("railway.bucket.head", "HEAD", key);
    if (!head.ok) {
      const put = await this.tracedFetch("railway.bucket.put", "PUT", key, {
        body: bytes,
        extraHeaders: {
          "Content-Type": "application/pdf",
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
      if (!put.ok) {
        throw new Error(`Railway Bucket PUT failed (${put.status}): ${await put.text()}`);
      }
    }

    return { storageKey, sha256, byteSize: bytes.byteLength };
  }

  async getSize(storageKey: string): Promise<number> {
    const key = this.objectKey(storageKey);
    const res = await this.tracedFetch("railway.bucket.head", "HEAD", key);
    if (!res.ok) throw new Error(`Railway Bucket HEAD failed (${res.status}) for ${storageKey}`);
    return Number(res.headers.get("content-length") ?? 0);
  }

  async getBytes(storageKey: string): Promise<Buffer> {
    const key = this.objectKey(storageKey);
    const res = await this.tracedFetch("railway.bucket.get", "GET", key);
    if (!res.ok) throw new Error(`Railway Bucket GET failed (${res.status}) for ${storageKey}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getRange(
    storageKey: string,
    start: number,
    end: number
  ): Promise<{ chunk: Buffer; totalSize: number }> {
    const key = this.objectKey(storageKey);
    const res = await this.tracedFetch("railway.bucket.get_range", "GET", key, {
      extraHeaders: { Range: `bytes=${start}-${end}` },
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`Railway Bucket Range GET failed (${res.status}) for ${storageKey}`);
    }
    const chunk = Buffer.from(await res.arrayBuffer());
    const match = res.headers.get("content-range")?.match(/\/(\d+)$/);
    const totalSize = match ? Number(match[1]) : chunk.byteLength;
    return { chunk, totalSize };
  }
}

/**
 * Content-addressed local filesystem / Railway Persistent Volume object store.
 * Automatically mounts under RAILWAY_VOLUME_MOUNT_PATH when a Railway Volume is attached.
 */
export class LocalFsObjectStore implements IObjectStore {
  readonly driver: "railway-volume" | "fs";
  private readonly rootDir: string;

  constructor(rootDir: string, isRailwayVolume = false) {
    this.driver = isRailwayVolume ? "railway-volume" : "fs";
    this.rootDir = path.resolve(rootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveKey(storageKey: string): string {
    const safe = storageKey.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.rootDir, safe);
  }

  async putPdf(bytes: Buffer): Promise<StoredObjectMeta> {
    const sha256 = sha256Hex(bytes);
    const storageKey = `${sha256}.pdf`;
    const filePath = this.resolveKey(storageKey);
    if (!fs.existsSync(filePath)) {
      await fs.promises.writeFile(filePath, bytes);
    }
    return {
      storageKey,
      sha256,
      byteSize: bytes.byteLength,
    };
  }

  async getBytes(storageKey: string): Promise<Buffer> {
    return fs.promises.readFile(this.resolveKey(storageKey));
  }

  async getSize(storageKey: string): Promise<number> {
    const stat = await fs.promises.stat(this.resolveKey(storageKey));
    return stat.size;
  }

  async getRange(
    storageKey: string,
    start: number,
    end: number
  ): Promise<{ chunk: Buffer; totalSize: number }> {
    const filePath = this.resolveKey(storageKey);
    const stat = await fs.promises.stat(filePath);
    const totalSize = stat.size;
    const clampedEnd = Math.min(end, totalSize - 1);
    const length = Math.max(0, clampedEnd - start + 1);

    const handle = await fs.promises.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return { chunk: buffer, totalSize };
    } finally {
      await handle.close();
    }
  }
}

/**
 * In-memory object store for fast automated tests.
 */
export class MemoryObjectStore implements IObjectStore {
  readonly driver = "memory" as const;
  private readonly map = new Map<string, Buffer>();

  async putPdf(bytes: Buffer): Promise<StoredObjectMeta> {
    const sha256 = sha256Hex(bytes);
    const storageKey = `${sha256}.pdf`;
    this.map.set(storageKey, Buffer.from(bytes));
    return { storageKey, sha256, byteSize: bytes.byteLength };
  }

  async getBytes(storageKey: string): Promise<Buffer> {
    const buf = this.map.get(storageKey);
    if (!buf) throw new Error(`Object not found: ${storageKey}`);
    return buf;
  }

  async getSize(storageKey: string): Promise<number> {
    return (await this.getBytes(storageKey)).byteLength;
  }

  async getRange(
    storageKey: string,
    start: number,
    end: number
  ): Promise<{ chunk: Buffer; totalSize: number }> {
    const buf = await this.getBytes(storageKey);
    const clampedEnd = Math.min(end, buf.byteLength - 1);
    return {
      chunk: buf.subarray(start, clampedEnd + 1),
      totalSize: buf.byteLength,
    };
  }
}

/**
 * Resolves Railway-native persistent storage in priority order:
 * 1. Railway Storage Bucket (BUCKET / ENDPOINT / ACCESS_KEY_ID / SECRET_ACCESS_KEY / REGION,
 *    also honoring RAILWAY_BUCKET_* and railway-bucket-credentials aliases)
 * 2. Railway Persistent Volume (RAILWAY_VOLUME_MOUNT_PATH or STORAGE_DIR)
 * 3. Local filesystem fallback for development
 */
export function createObjectStoreFromEnv(defaultLocalDir: string): IObjectStore {
  const bucket =
    process.env.RAILWAY_BUCKET_NAME ??
    process.env.BUCKET ??
    process.env.BUCKET_NAME ??
    process.env.AWS_S3_BUCKET_NAME;
  const endpoint =
    process.env.RAILWAY_BUCKET_ENDPOINT ??
    process.env.ENDPOINT ??
    process.env.AWS_ENDPOINT_URL;
  const accessKeyId =
    process.env.RAILWAY_BUCKET_ACCESS_KEY_ID ??
    process.env.ACCESS_KEY_ID ??
    process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey =
    process.env.RAILWAY_BUCKET_SECRET_ACCESS_KEY ??
    process.env.SECRET_ACCESS_KEY ??
    process.env.AWS_SECRET_ACCESS_KEY;

  if (bucket && endpoint && accessKeyId && secretAccessKey) {
    const urlStyleEnv = (process.env.RAILWAY_BUCKET_URL_STYLE ?? "virtual-hosted").toLowerCase();
    return new RailwayBucketStore({
      bucket,
      endpoint,
      region:
        process.env.RAILWAY_BUCKET_REGION ??
        process.env.REGION ??
        process.env.AWS_DEFAULT_REGION ??
        "auto",
      accessKeyId,
      secretAccessKey,
      urlStyle: urlStyleEnv === "path" ? "path" : "virtual-hosted",
      prefix: process.env.RAILWAY_BUCKET_PREFIX ?? "pdfs",
    });
  }

  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    return new LocalFsObjectStore(path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "blobs"), true);
  }

  if (process.env.STORAGE_DIR) {
    return new LocalFsObjectStore(process.env.STORAGE_DIR, true);
  }

  if (process.env.NODE_ENV === "production") {
    console.warn(
      `[storage] WARNING: No Railway Storage Bucket or Railway Volume is configured. Local path (${defaultLocalDir}) is ephemeral across deploys.`
    );
  }
  return new LocalFsObjectStore(defaultLocalDir, false);
}
