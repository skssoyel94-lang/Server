# Headless Media Resolver API

An authenticated, headless REST microservice that resolves publicly available media metadata for authorized source pages.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/api-server exec playwright install chromium` — install the managed Chromium browser
- Required env: `MEDIA_RESOLVER_API_KEY` is optional and overrides the configured development key

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/api-server/src/routes/resolve.ts` — authenticated GET/POST resolver endpoints and queue limits
- `artifacts/api-server/src/lib/media-resolver.ts` — Playwright lifecycle, request filtering, countdown handling, and metadata parsing
- `artifacts/api-server/src/lib/extraction-pool.ts` — bounded multi-worker extraction queue
- `artifacts/api-server/src/lib/media-types.ts` — request and response validation
- `lib/api-spec/openapi.yaml` — source-of-truth API contract

## Architecture decisions

- Each request gets a short-lived browser/context/page and all three are closed in `finally`, preventing cross-request state leakage.
- The pool bounds concurrent browser launches and rejects excess work with a structured `429` instead of allowing unbounded memory growth.
- Browser request interception blocks known ad/tracker hosts plus image, stylesheet, and font resources while preserving media and page scripts.
- Local/private/credential-bearing targets are rejected and navigation requests to private hosts are blocked to reduce SSRF risk.
- The resolver waits for ordinary countdowns but does not bypass CAPTCHAs, authentication, DRM, or other access controls.

## Product

The service exposes `/api/resolve/stream` with API-key authentication. It returns normalized qualities, server labels, audio languages, subtitle URLs, optional sizes, and detected season/episode groupings.

## User preferences

The user requested a pure headless API with no UI or frontend components.

## Gotchas

- `BROWSER_EXECUTABLE_PATH` can point to a system Chromium binary when the Playwright-managed browser is not present.
- `ALLOWED_SOURCE_HOSTS` can be set to a comma-separated host allowlist for production deployments.
- The default API key matches the requested development key; set `MEDIA_RESOLVER_API_KEY` in production rather than relying on the fallback.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
