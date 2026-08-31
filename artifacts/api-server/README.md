# Headless Media Resolver API

This artifact is a background-only Express service. It has no frontend routes or rendered UI.

## Endpoint

`POST /api/resolve/stream`

```bash
curl -X POST "$BASE_URL/api/resolve/stream" \
  -H "content-type: application/json" \
  -H "x-api-key: $MEDIA_RESOLVER_API_KEY" \
  -d '{"url":"https://authorized.example/media/page","tmdb_id":"12345"}'
```

`GET /api/resolve/stream?url=...` is also supported. For GET requests, the key may be sent as `x-api-key`, `Authorization: Bearer ...`, or the `apiKey` query parameter.

The response includes `streams` with detected quality, server, direct media URL, audio labels, subtitle URLs, and optional file sizes. Detected `S01E02`-style links are also grouped into `seasons`.

## Configuration

- `MEDIA_RESOLVER_API_KEY` — override the development API key.
- `ALLOWED_SOURCE_HOSTS` — optional comma-separated host allowlist.
- `RESOLVER_CONCURRENCY` — concurrent browser jobs, default `3`, max `8`.
- `RESOLVER_MAX_QUEUE` — queued jobs, default `32`, max `200`.
- `BROWSER_EXECUTABLE_PATH` — optional Chromium executable path.
- `RESOLVER_USER_AGENT` — optional browser user agent.
- `CORS_ORIGIN` — optional allowed origin. CORS is disabled by default.

The hard request deadline is 30 seconds. The resolver is intended for authorized sources and does not bypass CAPTCHAs, authentication, DRM, or access controls.