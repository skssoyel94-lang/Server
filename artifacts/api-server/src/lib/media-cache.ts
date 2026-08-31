import { createHash } from "node:crypto";
import { createClient, type RedisClientType } from "redis";
import { logger } from "./logger";
import {
  ResolveResponseSchema,
  type ResolveResponse,
  type ResolveInput,
} from "./media-types";

const MIN_TTL_SECONDS = 12 * 60 * 60;
const MAX_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_TTL_SECONDS = 18 * 60 * 60;

type LocalEntry = {
  value: ResolveResponse;
  expiresAt: number;
};

export class MediaCache {
  private readonly local = new Map<string, LocalEntry>();
  private readonly maxEntries: number;
  private readonly ttlSeconds: number;
  private readonly redis?: RedisClientType;
  private redisReady: Promise<void> | undefined;

  constructor() {
    this.maxEntries = readInt(process.env["CACHE_MAX_ENTRIES"], 2_000, 50_000);
    this.ttlSeconds = clampTtl(
      readInt(process.env["CACHE_TTL_SECONDS"], DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS),
    );

    const redisUrl = process.env["REDIS_URL"];
    if (redisUrl) {
      const client = createClient({ url: redisUrl });
      client.on("error", (error) => {
        logger.warn({ err: error }, "Redis cache connection error");
      });
      this.redis = client;
      this.redisReady = client
        .connect()
        .then(() => undefined)
        .catch((error) => {
          logger.warn({ err: error }, "Redis unavailable; using in-memory cache");
        });
    }
  }

  get ttl() {
    return this.ttlSeconds;
  }

  async get(key: string) {
    const localValue = this.getLocal(key);
    if (localValue) return localValue;
    if (!this.redis || !this.redisReady) return undefined;

    await this.redisReady;
    if (!this.redis.isReady) return undefined;
    const raw = await this.redis.get(key).catch((error) => {
      logger.warn({ err: error }, "Redis cache read failed");
      return null;
    });
    if (!raw) return undefined;

    const parsed = parseCachedResponse(raw);
    if (!parsed) return undefined;
    this.setLocal(key, parsed, this.ttlSeconds);
    return parsed;
  }

  async set(key: string, value: ResolveResponse, ttlSeconds = this.ttlSeconds) {
    const validated = ResolveResponseSchema.parse(value);
    const ttl = clampTtl(ttlSeconds);
    this.setLocal(key, validated, ttl);

    if (!this.redis || !this.redisReady) return;
    await this.redisReady;
    if (!this.redis.isReady) return;
    await this.redis
      .setEx(key, ttl, JSON.stringify(validated))
      .catch((error) => logger.warn({ err: error }, "Redis cache write failed"));
  }

  private getLocal(key: string) {
    const entry = this.local.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.local.delete(key);
      return undefined;
    }
    // Reinsert so the Map also acts as a small LRU for hot entries.
    this.local.delete(key);
    this.local.set(key, entry);
    return entry.value;
  }

  private setLocal(key: string, value: ResolveResponse, ttlSeconds: number) {
    this.local.delete(key);
    this.local.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1_000,
    });
    while (this.local.size > this.maxEntries) {
      const oldest = this.local.keys().next().value;
      if (oldest === undefined) break;
      this.local.delete(oldest);
    }
  }
}

export function cacheKeyFor(input: ResolveInput) {
  if (input.id) {
    return `media-resolver:id:${encodeURIComponent(input.id.trim().toLowerCase())}`;
  }
  if (!input.url) {
    throw new Error("Cannot derive a cache key without id or url");
  }
  const digest = createHash("sha256").update(input.url).digest("hex").slice(0, 32);
  return `media-resolver:url:${digest}`;
}

function parseCachedResponse(raw: string) {
  try {
    const result = ResolveResponseSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function clampTtl(value: number) {
  return Math.min(Math.max(value, MIN_TTL_SECONDS), MAX_TTL_SECONDS);
}

function readInt(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}