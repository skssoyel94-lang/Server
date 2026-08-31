import { Router, type IRouter, type Request, type Response } from "express";
import { ResolverError, ExtractionPool } from "../lib/extraction-pool";
import { resolveMedia } from "../lib/media-resolver";
import {
  ResolveInputSchema,
  ResolveResponseSchema,
  type ResolveInput,
} from "../lib/media-types";
import { requireApiKey } from "../middlewares/api-key";

const router: IRouter = Router();
const maxRuntimeMs = 30_000;
const pool = new ExtractionPool(
  readPositiveInt(process.env["RESOLVER_CONCURRENCY"], 3, 8),
  readPositiveInt(process.env["RESOLVER_MAX_QUEUE"], 32, 200),
);

router.post("/resolve/stream", requireApiKey, async (req, res, next) => {
  try {
    const input = ResolveInputSchema.parse(req.body);
    await handleResolution(input, req, res);
  } catch (error) {
    next(error);
  }
});

router.get("/resolve/stream", requireApiKey, async (req, res, next) => {
  try {
    const input = ResolveInputSchema.parse({
      url: req.query["url"],
      tmdb_id: req.query["tmdb_id"],
      title: req.query["title"],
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
  const startedAt = Date.now();
  const result = await pool.run(
    (signal) => resolveMedia(input, signal),
    maxRuntimeMs,
  );
  const response = ResolveResponseSchema.parse({
    success: true,
    ...result,
    execution_time_ms: Date.now() - startedAt,
  });
  req.log.info(
    {
      targetHost: new URL(input.url).hostname,
      streamCount: response.streams.length,
      executionTimeMs: response.execution_time_ms,
      pool: pool.stats,
    },
    "Media resolution completed",
  );
  res.json(response);
}

function readPositiveInt(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

export { router as resolveRouter };