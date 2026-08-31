import { timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { ResolverError } from "../lib/extraction-pool";

const DEFAULT_API_KEY = "api.sksoyel1513.com";

export const requireApiKey: RequestHandler = (req, _res, next) => {
  const configuredKey = process.env["MEDIA_RESOLVER_API_KEY"] ?? DEFAULT_API_KEY;
  const suppliedKey =
    req.header("x-api-key") ??
    req.header("authorization")?.replace(/^Bearer\s+/i, "") ??
    (typeof req.query["apiKey"] === "string" ? req.query["apiKey"] : undefined);

  if (!suppliedKey || !safeEqual(suppliedKey, configuredKey)) {
    next(new ResolverError("A valid API key is required", 401, "invalid_api_key"));
    return;
  }
  next();
};

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}