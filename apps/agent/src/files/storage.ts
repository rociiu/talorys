import { AppError } from "../api/errors";
import { assertManagedKey, managedPrefix } from "./security";

export interface StoredObjectMeta {
  key: string;
  size: number;
  etag: string | null;
  contentType?: string;
}

export interface StoredObjectBody extends StoredObjectMeta {
  body: ReadableStream<Uint8Array>;
}

export interface StoragePutOptions {
  contentType?: string;
  /** Attempt conditional create (onlyIf object does not already exist) when supported. */
  onlyIfAbsent?: boolean;
}

export interface StorageGetOptions {
  range?: { offset: number; length: number };
}

export interface StorageListResult {
  objects: StoredObjectMeta[];
  truncated: boolean;
  cursor?: string;
}

/** Narrow storage adapter interface. Ships R2 Standard plus a deterministic in-memory test adapter. */
export interface FileStorage {
  readonly installationId: string;
  put(key: string, value: ReadableStream<Uint8Array> | Uint8Array | string, opts?: StoragePutOptions): Promise<StoredObjectMeta>;
  head(key: string): Promise<StoredObjectMeta | null>;
  get(key: string, opts?: StorageGetOptions): Promise<StoredObjectBody | null>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<void>;
  list(opts?: { cursor?: string; limit?: number; subprefix?: string }): Promise<StorageListResult>;
}

export class R2FileStorage implements FileStorage {
  constructor(
    private readonly bucket: R2Bucket,
    readonly installationId: string,
  ) {}

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array | string,
    opts: StoragePutOptions = {},
  ): Promise<StoredObjectMeta> {
    assertManagedKey(this.installationId, key);
    const putOpts: R2PutOptions = {
      ...(opts.contentType ? { httpMetadata: { contentType: opts.contentType } } : {}),
      ...(opts.onlyIfAbsent ? { onlyIf: { etagDoesNotMatch: "*" } } : {}),
    };
    const obj = await this.bucket.put(key, value, putOpts);
    if (!obj) {
      throw new AppError("CONFLICT", "Storage object already exists at attempt key.");
    }
    return {
      key: obj.key,
      size: obj.size,
      etag: obj.httpEtag ?? obj.etag ?? null,
      contentType: obj.httpMetadata?.contentType,
    };
  }

  async head(key: string): Promise<StoredObjectMeta | null> {
    assertManagedKey(this.installationId, key);
    const obj = await this.bucket.head(key);
    if (!obj) return null;
    return {
      key: obj.key,
      size: obj.size,
      etag: obj.httpEtag ?? obj.etag ?? null,
      contentType: obj.httpMetadata?.contentType,
    };
  }

  async get(key: string, opts: StorageGetOptions = {}): Promise<StoredObjectBody | null> {
    assertManagedKey(this.installationId, key);
    let obj: R2ObjectBody | null;
    try {
      obj = await this.bucket.get(key, opts.range ? { range: opts.range } : undefined);
    } catch (error) {
      // Cloudflare R2 throws error (10039) when a requested byte range cannot be satisfied.
      const msg = error instanceof Error ? error.message : String(error);
      if (opts.range && (msg.includes("10039") || /range/i.test(msg))) {
        throw new AppError("RANGE_NOT_SATISFIABLE", "Requested byte range cannot be satisfied.");
      }
      throw error;
    }
    if (!obj?.body) return null;
    return {
      key: obj.key,
      size: obj.size,
      etag: obj.httpEtag ?? obj.etag ?? null,
      contentType: obj.httpMetadata?.contentType,
      body: obj.body,
    };
  }

  async delete(key: string): Promise<void> {
    assertManagedKey(this.installationId, key);
    await this.bucket.delete(key);
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (const key of keys) assertManagedKey(this.installationId, key);
    for (let i = 0; i < keys.length; i += 1000) {
      await this.bucket.delete(keys.slice(i, i + 1000));
    }
  }

  async list(opts: { cursor?: string; limit?: number; subprefix?: string } = {}): Promise<StorageListResult> {
    const base = managedPrefix(this.installationId);
    const prefix = opts.subprefix ? `${base}${opts.subprefix.replace(/^\/+/, "")}` : base;
    const listed = await this.bucket.list({
      prefix,
      cursor: opts.cursor,
      limit: Math.min(Math.max(1, opts.limit ?? 100), 1000),
    });
    return {
      objects: listed.objects.map((o) => ({
        key: o.key,
        size: o.size,
        etag: o.httpEtag ?? o.etag ?? null,
        contentType: o.httpMetadata?.contentType,
      })),
      truncated: listed.truncated,
      cursor: listed.truncated ? listed.cursor : undefined,
    };
  }
}

export interface MemoryStorageFaults {
  failNextPut?: Error | null;
  failNextHead?: Error | null;
  failNextGet?: Error | null;
  failNextDelete?: Error | null;
  failNextList?: Error | null;
  failDeleteKeys?: Set<string>;
  /** Runs right after storing bytes inside `put`, simulating R2 success followed by SQLite/network error. */
  failAfterPutWrite?: Error | null;
  onPut?: (key: string) => Promise<void> | void;
  afterPutWrite?: (key: string) => Promise<void> | void;
  onDelete?: (key: string) => Promise<void> | void;
}

/** Deterministic in-memory adapter with fault-injection hooks for unit and crash-recovery tests. */
export class MemoryFileStorage implements FileStorage {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string; contentType?: string }>();
  readonly faults: MemoryStorageFaults = {};
  private seq = 1;

  constructor(readonly installationId = "test") {}

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array | string,
    opts: StoragePutOptions = {},
  ): Promise<StoredObjectMeta> {
    assertManagedKey(this.installationId, key);
    if (this.faults.onPut) await this.faults.onPut(key);
    if (this.faults.failNextPut) {
      const err = this.faults.failNextPut;
      this.faults.failNextPut = null;
      throw err;
    }
    if (opts.onlyIfAbsent && this.objects.has(key)) {
      throw new AppError("CONFLICT", "Storage object already exists at attempt key.");
    }
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = new Uint8Array(value);
    } else {
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = value.getReader();
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (!chunk) continue;
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    }
    const etag = `"mem-${this.seq++}"`;
    this.objects.set(key, { bytes, etag, contentType: opts.contentType });
    if (this.faults.afterPutWrite) await this.faults.afterPutWrite(key);
    if (this.faults.failAfterPutWrite) {
      const err = this.faults.failAfterPutWrite;
      this.faults.failAfterPutWrite = null;
      throw err;
    }
    return { key, size: bytes.byteLength, etag, contentType: opts.contentType };
  }

  async head(key: string): Promise<StoredObjectMeta | null> {
    assertManagedKey(this.installationId, key);
    if (this.faults.failNextHead) {
      const err = this.faults.failNextHead;
      this.faults.failNextHead = null;
      throw err;
    }
    const obj = this.objects.get(key);
    if (!obj) return null;
    return { key, size: obj.bytes.byteLength, etag: obj.etag, contentType: obj.contentType };
  }

  async get(key: string, opts: StorageGetOptions = {}): Promise<StoredObjectBody | null> {
    assertManagedKey(this.installationId, key);
    if (this.faults.failNextGet) {
      const err = this.faults.failNextGet;
      this.faults.failNextGet = null;
      throw err;
    }
    const obj = this.objects.get(key);
    if (!obj) return null;
    const slice = opts.range ? obj.bytes.subarray(opts.range.offset, opts.range.offset + opts.range.length) : obj.bytes;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(slice));
        controller.close();
      },
    });
    return { key, size: obj.bytes.byteLength, etag: obj.etag, contentType: obj.contentType, body };
  }

  async delete(key: string): Promise<void> {
    assertManagedKey(this.installationId, key);
    if (this.faults.onDelete) await this.faults.onDelete(key);
    if (this.faults.failDeleteKeys?.has(key)) {
      throw new Error(`Injected delete failure for ${key}`);
    }
    if (this.faults.failNextDelete) {
      const err = this.faults.failNextDelete;
      this.faults.failNextDelete = null;
      throw err;
    }
    this.objects.delete(key);
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (const key of keys) assertManagedKey(this.installationId, key);
    for (const key of keys) await this.delete(key);
  }

  async list(opts: { cursor?: string; limit?: number; subprefix?: string } = {}): Promise<StorageListResult> {
    if (this.faults.failNextList) {
      const err = this.faults.failNextList;
      this.faults.failNextList = null;
      throw err;
    }
    const base = managedPrefix(this.installationId);
    const prefix = opts.subprefix ? `${base}${opts.subprefix.replace(/^\/+/, "")}` : base;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const startIdx = opts.cursor ? Number(opts.cursor) : 0;
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000);
    const page = keys.slice(startIdx, startIdx + limit);
    const truncated = startIdx + limit < keys.length;
    return {
      objects: page.map((k) => {
        const o = this.objects.get(k)!;
        return { key: k, size: o.bytes.byteLength, etag: o.etag, contentType: o.contentType };
      }),
      truncated,
      cursor: truncated ? String(startIdx + limit) : undefined,
    };
  }
}
