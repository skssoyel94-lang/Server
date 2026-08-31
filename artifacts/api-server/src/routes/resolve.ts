import { Router, type IRouter, type Request, type Response } from "express";
import { ResolutionService } from "../lib/resolution-service";
import {
  PrefetchRequestSchema,
  ResolveInputSchema,
  type ResolveInput,
} from "../lib/media-types";
import { requireApiKey } from "../middlewares/api-key";

const router: IRouter = Router();
const resolutionService = new ResolutionService();

router.post("/resolve/stream", requireApiKey, async (req, res, next) => {
  try {
    const input = ResolveInputSchema.parse(req.body);
    await handleResolution(input, req, res);
  } catch (error) {
    next(error);
  }
});

router.post("/resolve/prefetch", requireApiKey, async (req, res, next) => {
  try {
    const { items } = PrefetchRequestSchema.parse(req.body);
    const queue = resolutionService.enqueuePrefetch(items);
    res.status(202).json({
      success: true,
      ...queue,
      ...resolutionService.stats,
    });
  } catch (error) {
    next(error);
  }
});

router.get("/resolve/stream", requireApiKey, async (req, res, next) => {
  try {
    const input = ResolveInputSchema.parse({
      id: queryValue(req.query["id"]),
      url: req.query["url"],
      tmdb_id: queryValue(req.query["tmdb_id"]),
      title: queryValue(req.query["title"]),
      sources: querySources(req.query["sources"]),
    });
    await handleResolution(input, req, res);
  } catch (error) {
    next(error);
  }
});

async function handleResolution(
  input: ResolveInput,
  req: Request,
  res: Response,
) {
  const result = await resolutionService.resolve(input);
  res.setHeader("X-Cache", result.cacheHit ? "HIT" : "MISS");
  req.log.info(
    {
      cacheKey: result.key,
      cacheHit: result.cacheHit,
      targetHost: input.url ? new URL(input.url).hostname : undefined,
      streamCount: result.response.streams.length,
      executionTimeMs: result.response.execution_time_ms,
      pool: resolutionService.stats.browser_pool,
    },
    "Media resolution completed",
  );
  res.json(result.response);
}

function queryValue(value: unknown) {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function querySources(value: unknown) {
  const values = Array.isArray(value) ? value : [value];
  return values
    .flatMap((item) => (typeof item === "string" ? item.split(",") : []))
    .map((item) => item.trim())
    .filter(Boolean);
}

export { router as resolveRouter };