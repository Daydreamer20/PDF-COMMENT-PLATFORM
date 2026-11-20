import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import type {
  DirectoryEvent,
  PrivacyMode,
  ProjectedActorProfile,
  Role,
  SuggestionStatus,
} from "@pdf-collab/shared-types";

export interface WsTicketClaims {
  userId: string;
  actorId: string;
  documentId: string;
  role: Role;
  privacyMode: PrivacyMode;
  profile: ProjectedActorProfile;
}

export interface ITicketStore {
  issue(token: string, claims: WsTicketClaims, ttlSeconds: number): Promise<void>;
  consume(token: string): Promise<WsTicketClaims | null>;
  close(): Promise<void>;
}

export type BackplaneMessage =
  | {
      kind: "YJS_UPDATE";
      documentId: string;
      originNodeId: string;
      updateBase64: string;
    }
  | {
      kind: "DIRECTORY_EVENT";
      documentId: string;
      originNodeId: string;
      event: DirectoryEvent;
    }
  | {
      kind: "SERVER_SUGGESTION_DECISION";
      documentId: string;
      originNodeId: string;
      decisions: Array<{
        suggestionId: string;
        status: SuggestionStatus;
        supersededById: string | null;
        commitSeq: number | null;
        version: number;
      }>;
    };

export interface IRealtimeBackplane {
  publish(channel: string, message: BackplaneMessage): Promise<void>;
  subscribe(channel: string, handler: (message: BackplaneMessage) => void): () => void;
  close(): Promise<void>;
}

/**
 * In-memory single-process ticket store (used when REDIS_URL is not configured).
 */
export class MemoryTicketStore implements ITicketStore {
  private readonly store = new Map<string, { claims: WsTicketClaims; expiresAt: number }>();

  async issue(token: string, claims: WsTicketClaims, ttlSeconds: number): Promise<void> {
    this.store.set(token, {
      claims,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async consume(token: string): Promise<WsTicketClaims | null> {
    const entry = this.store.get(token);
    if (!entry) return null;
    this.store.delete(token); // Single-use atomic consume
    if (Date.now() > entry.expiresAt) return null;
    return entry.claims;
  }

  async close(): Promise<void> {
    this.store.clear();
  }
}

export function createRailwaySafeRedis(redisUrl: string): Redis {
  // family: 0 enables dual-stack IPv4 + IPv6 resolution, which is REQUIRED
  // for Railway private networking (*.railway.internal resolves to IPv6 AAAA).
  const client = new Redis(redisUrl, {
    family: 0,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 250, 3_000);
    },
  });
  client.on("error", (err) => {
    console.error("[redis] connection error:", err.message);
  });
  return client;
}

/**
 * Redis / Valkey production ticket store using atomic GETDEL.
 */
export class RedisTicketStore implements ITicketStore {
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = createRailwaySafeRedis(redisUrl);
  }

  async issue(token: string, claims: WsTicketClaims, ttlSeconds: number): Promise<void> {
    await this.redis.set(`ws:ticket:${token}`, JSON.stringify(claims), "EX", ttlSeconds);
  }

  async consume(token: string): Promise<WsTicketClaims | null> {
    const raw = await this.redis.getdel(`ws:ticket:${token}`);
    if (!raw) return null;
    return JSON.parse(raw) as WsTicketClaims;
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * In-memory event bus backplane for single-node dev & automated tests.
 */
export class MemoryBackplane implements IRealtimeBackplane {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  async publish(channel: string, message: BackplaneMessage): Promise<void> {
    this.emitter.emit(channel, message);
  }

  subscribe(channel: string, handler: (message: BackplaneMessage) => void): () => void {
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

/**
 * Redis / Valkey Pub/Sub backplane for horizontally scaled Sync Gateway pods.
 */
export class RedisBackplane implements IRealtimeBackplane {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, Set<(msg: BackplaneMessage) => void>>();

  constructor(redisUrl: string) {
    this.pub = createRailwaySafeRedis(redisUrl);
    this.sub = createRailwaySafeRedis(redisUrl);
    this.sub.on("message", (channel, raw) => {
      const set = this.handlers.get(channel);
      if (!set) return;
      try {
        const parsed = JSON.parse(raw) as BackplaneMessage;
        for (const fn of set) fn(parsed);
      } catch {
        // Ignore malformed messages
      }
    });
  }

  async publish(channel: string, message: BackplaneMessage): Promise<void> {
    await this.pub.publish(channel, JSON.stringify(message));
  }

  subscribe(channel: string, handler: (message: BackplaneMessage) => void): () => void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      void this.sub.subscribe(channel);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.handlers.delete(channel);
        void this.sub.unsubscribe(channel);
      }
    };
  }

  async close(): Promise<void> {
    await Promise.all([this.pub.quit(), this.sub.quit()]);
  }
}

export function docBackplaneChannel(documentId: string): string {
  return `doc:${documentId}:events`;
}

export interface IDistributedLock {
  /**
   * Attempts to acquire a distributed mutex for `ttlMs`.
   * Returns a release callback if acquired, or `null` if held by another replica.
   */
  acquire(key: string, ttlMs: number): Promise<(() => Promise<void>) | null>;
  close(): Promise<void>;
}

export class MemoryDistributedLock implements IDistributedLock {
  private readonly locks = new Map<string, { token: string; expiresAt: number }>();

  async acquire(key: string, ttlMs: number): Promise<(() => Promise<void>) | null> {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = crypto.randomUUID();
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return async () => {
      const cur = this.locks.get(key);
      if (cur && cur.token === token) {
        this.locks.delete(key);
      }
    };
  }

  async close(): Promise<void> {
    this.locks.clear();
  }
}

const LUA_RELEASE_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/**
 * Multi-replica Redis mutex using atomic SET NX PX + Lua compare-and-delete.
 */
export class RedisDistributedLock implements IDistributedLock {
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = createRailwaySafeRedis(redisUrl);
  }

  async acquire(key: string, ttlMs: number): Promise<(() => Promise<void>) | null> {
    const token = crypto.randomUUID();
    const ok = await this.redis.set(key, token, "PX", ttlMs, "NX");
    if (ok !== "OK") return null;

    return async () => {
      try {
        await this.redis.eval(LUA_RELEASE_LOCK, 1, key, token);
      } catch {
        // TTL guarantees lock expiry even if unlock fails transiently
      }
    };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
