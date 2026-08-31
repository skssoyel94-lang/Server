import { ResolverError, ExtractionPool } from "./extraction-pool";
import { MediaCache, cacheKeyFor } from "./media-cache";
import { PrefetchQueue } from "./prefetch-queue";
import { resolveMedia, type ResolveResult } from "./media-resolver";
import {
  ResolveResponseSchema,
  type ResolveInput,
  type ResolveResponse,
  type ResolvedSeason,
  type ResolvedStream,
} from "./media-types";
import { logger } from "./logger";

const MAX_RUNTIME_MS = 30_000;

type ResolvedPayload = Omit<ResolveResult, "execution_time_ms">;

export class ResolutionService {
  private readonly cache = new MediaCache();
  private readonly browserPool = new ExtractionPool(
    readPositiveInt(process.env["RESOLVER_CONCURRENCY"], 3, 8),
    readPositiveInt(process.env["RESOLVER_MAX_QUEUE"], 32, 200),
  );
  private readonly prefetchQueue = new PrefetchQueue(
    readPositiveInt(process.env["PREFETCH_CONCURRENCY"], 1, 4),
    readPositiveInt(process.env["PREFETCH_MAX_QUEUE"], 64, 500),
  );
  private readonly inFlight = new Map<string, Promise<ResolveResponse>>();

  async resolve(input: ResolveInput) {
    const key = cacheKeyFor(input);
    const cached = await this.cache.get(key);
    if (cached) return { response: cached, cacheHit: true, key };

    if (!input.url) {
      throw new ResolverError(
        "No cached result exists for this id. Include url to resolve it.",
        404,
        "cache_miss",
      );
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return { response: await existing, cacheHit: false, key };
    }

    const promise = this.resolveAndCache(input, key);
    this.inFlight.set(key, promise);
    try {
      return { response: await promise, cacheHit: false, key };
    } finally {
      this.inFlight.delete(key);
    }
  }

  enqueuePrefetch(inputs: ResolveInput[]) {
    const items = inputs.map((input) => ({ key: cacheKeyFor(input), input }));
    return this.prefetchQueue.enqueue(items, async (input) => {
      await this.resolve(input);
    });
  }

  get stats() {
    return {
      cache_ttl_seconds: this.cache.ttl,
      prefetch_queue_depth: this.prefetchQueue.depth,
      browser_pool: this.browserPool.stats,
    };
  }

  private async resolveAndCache(input: ResolveInput, key: string) {
    const startedAt = Date.now();
    const sources = [...new Set([input.url, ...(input.sources ?? [])])];
    const jobs = sources.map((source) =>
      this.browserPool.run(
        (signal) => resolveMedia({ ...input, url: source }, signal),
        MAX_RUNTIME_MS,
      ),
    );

    const saveAll = Promise.allSettled(jobs).then((results) => {
      const successful = results
        .filter(
          (result): result is PromiseFulfilledResult<ResolvedPayload> =>
            result.status === "fulfilled",
        )
        .map((result) => result.value);
      if (successful.length === 0) return;
      const merged = mergePayloads(successful);
      return this.cache.set(
        key,
        toResponse(merged, Date.now() - startedAt),
      );
    });
    void saveAll.catch((error) => {
      logger.warn({ err: error }, "Background stream cache merge failed");
    });

    let fastest: ResolvedPayload;
    try {
      fastest = await Promise.any(jobs);
    } catch {
      throw new ResolverError(
        "None of the configured sources returned a direct media stream.",
        502,
        "all_sources_failed",
      );
    }

    const response = toResponse(fastest, Date.now() - startedAt);
    await this.cache.set(key, response);
    return response;
  }
}

function toResponse(payload: ResolvedPayload, executionTimeMs: number) {
  return ResolveResponseSchema.parse({
    success: true,
    ...payload,
    execution_time_ms: executionTimeMs,
  });
}

function mergePayloads(payloads: ResolvedPayload[]): ResolvedPayload {
  const first = payloads[0];
  const streamMap = new Map<string, ResolvedStream>();
  for (const payload of payloads) {
    for (const stream of payload.streams) {
      const key = `${stream.stream_url}|${stream.quality}`;
      const current = streamMap.get(key);
      if (!current) {
        streamMap.set(key, stream);
        continue;
      }
      streamMap.set(key, {
        ...current,
        audio: [...new Set([...current.audio, ...stream.audio])],
        subtitles: mergeSubtitles(current.subtitles, stream.subtitles),
        size: current.size ?? stream.size,
      });
    }
  }
  return {
    title: first.title,
    tmdb_id: first.tmdb_id,
    streams: [...streamMap.values()],
    seasons: mergeSeasons(payloads),
  };
}

function mergeSeasons(payloads: ResolvedPayload[]) {
  const seasons = new Map<number, Map<number, ResolvedStream[]>>();
  for (const payload of payloads) {
    for (const season of payload.seasons ?? []) {
      const episodes = seasons.get(season.season) ?? new Map();
      for (const episode of season.episodes) {
        const streams = episodes.get(episode.episode) ?? [];
        episodes.set(episode.episode, [...streams, ...episode.streams]);
      }
      seasons.set(season.season, episodes);
    }
  }
  if (seasons.size === 0) return undefined;
  return [...seasons.entries()].map(
    ([season, episodes]): ResolvedSeason => ({
      season,
      episodes: [...episodes.entries()].map(([episode, streams]) => ({
        episode,
        streams: dedupeStreams(streams),
      })),
    }),
  );
}

function mergeSubtitles(
  first: ResolvedStream["subtitles"],
  second: ResolvedStream["subtitles"],
) {
  const all = [...(first ?? []), ...(second ?? [])];
  const seen = new Set<string>();
  const unique = all.filter((subtitle) => {
    if (seen.has(subtitle.url)) return false;
    seen.add(subtitle.url);
    return true;
  });
  return unique.length > 0 ? unique : undefined;
}

function dedupeStreams(streams: ResolvedStream[]) {
  const seen = new Set<string>();
  return streams.filter((stream) => {
    const key = `${stream.stream_url}|${stream.quality}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readPositiveInt(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}