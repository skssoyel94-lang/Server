import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Request,
  type Route,
} from "playwright";
import { access, constants, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ResolverError } from "./extraction-pool";
import type {
  ResolveInput,
  ResolvedSeason,
  ResolvedStream,
  Subtitle,
} from "./media-types";

const MAX_PAGE_TEXT = 400_000;
const COUNTDOWN_WAIT_MS = 10_000;
const execFileAsync = promisify(execFile);
const BLOCKED_HOST_PATTERNS = [
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)googlesyndication\.com$/i,
  /(^|\.)googleadservices\.com$/i,
  /(^|\.)googletagmanager\.com$/i,
  /(^|\.)adnxs\.com$/i,
  /(^|\.)adsrvr\.org$/i,
  /(^|\.)scorecardresearch\.com$/i,
  /(^|\.)quantserve\.com$/i,
  /(^|\.)zedo\.com$/i,
  /(^|\.)popads\.net$/i,
  /(^|\.)popcash\.net$/i,
  /(^|\.)exoclick\.com$/i,
  /(^|\.)juicyads\.com$/i,
  /(^|\.)onclick\.com$/i,
];
const MEDIA_EXTENSIONS = /\.(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|avi)(?:$|[?#])/i;
const SUBTITLE_EXTENSIONS = /\.(?:vtt|srt)(?:$|[?#])/i;
const KNOWN_LANGUAGES = [
  "Hindi",
  "English",
  "Bengali",
  "Tamil",
  "Telugu",
  "Malayalam",
  "Kannada",
  "Marathi",
  "Punjabi",
  "Urdu",
  "Spanish",
  "French",
  "German",
  "Korean",
  "Japanese",
  "Chinese",
  "Arabic",
];

type PageItem = {
  url: string;
  label: string;
  kind: "element" | "script";
};

type PageSnapshot = {
  title: string;
  items: PageItem[];
  bodyText: string;
};

type EpisodeRef = {
  season: number;
  episode: number;
};

export async function resolveMedia(
  input: ResolveInput,
  signal: AbortSignal,
): Promise<Omit<ResolveResult, "execution_time_ms">> {
  if (!input.url) {
    throw new ResolverError("url is required for stream resolution", 400, "invalid_url");
  }
  assertSafeTarget(input.url);

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let abortHandler: (() => void) | undefined;

  try {
    const executablePath = await findManagedChromium();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-setuid-sandbox",
      ],
    });
    context = await browser.newContext({
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
      userAgent:
        process.env["RESOLVER_USER_AGENT"] ??
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
    });
    page = await context.newPage();

    abortHandler = () => {
      void page?.close().catch(() => undefined);
    };
    signal.addEventListener("abort", abortHandler, { once: true });

    await installPageGuards(context, page);
    throwIfAborted(signal);
    await page.goto(input.url, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    throwIfAborted(signal);

    await normalizeNewWindowLinks(page);
    await waitForCountdown(page, signal);
    await maybeClickContinue(page, signal);
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {
      // A stream page may intentionally keep connections open.
    });
    throwIfAborted(signal);

    const snapshot = await snapshotPage(page);
    return buildResolution(input, input.url, snapshot);
  } catch (error) {
    if (signal.aborted) {
      throw new ResolverError(
        "Resolution was cancelled after exceeding the request timeout.",
        504,
        "resolution_timeout",
      );
    }
    if (error instanceof ResolverError) throw error;
    const message = error instanceof Error ? error.message : "Unknown browser error";
    if (/Executable doesn't exist|browserType\.launch/i.test(message)) {
      throw new ResolverError(
        "Chromium is not installed. Set BROWSER_EXECUTABLE_PATH to a Chromium binary.",
        503,
        "browser_unavailable",
      );
    }
    throw new ResolverError(`Unable to resolve the target page: ${message}`, 502);
  } finally {
    if (abortHandler) signal.removeEventListener("abort", abortHandler);
    if (page) await page.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
  }
}

export type ResolveResult = {
  title: string;
  tmdb_id?: string;
  streams: ResolvedStream[];
  seasons?: ResolvedSeason[];
  execution_time_ms: number;
};

async function installPageGuards(context: BrowserContext, page: Page) {
  await page.route("**/*", async (route: Route) => {
    const request = route.request();
    const url = request.url();
    if (shouldBlockRequest(request)) {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    if (isPrivateOrLocalUrl(url)) {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  });

  page.on("dialog", (dialog) => {
    void dialog.dismiss().catch(() => undefined);
  });
  page.on("popup", (popup) => {
    void popup.close().catch(() => undefined);
  });
  context.on("page", (newPage) => {
    if (newPage !== page) void newPage.close().catch(() => undefined);
  });

  await page.addInitScript(() => {
    const originalOpen = window.open;
    window.open = (...args) => {
      const opened = originalOpen.apply(window, args);
      void opened?.close();
      return null;
    };
    document.addEventListener("DOMContentLoaded", () => {
      document
        .querySelectorAll<HTMLAnchorElement>('a[target="_blank"], a[target="_new"]')
        .forEach((anchor) => anchor.setAttribute("target", "_self"));
    });
  });
}

function shouldBlockRequest(request: Request) {
  let hostname = "";
  try {
    hostname = new URL(request.url()).hostname;
  } catch {
    return false;
  }
  if (BLOCKED_HOST_PATTERNS.some((pattern) => pattern.test(hostname))) return true;
  return ["image", "stylesheet", "font"].includes(request.resourceType());
}

async function normalizeNewWindowLinks(page: Page) {
  await page
    .evaluate(() => {
      document
        .querySelectorAll<HTMLAnchorElement>('a[target="_blank"], a[target="_new"]')
        .forEach((anchor) => anchor.setAttribute("target", "_self"));
    })
    .catch(() => undefined);
}

async function waitForCountdown(page: Page, signal: AbortSignal) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < COUNTDOWN_WAIT_MS) {
    throwIfAborted(signal);
    const countdown = await page
      .evaluate(() => {
        const text = document.body?.innerText ?? "";
        const match = text.match(
          /\b(\d{1,2})\s*(?:seconds?|secs?|s)\b/i,
        );
        return match ? Number(match[1]) : 0;
      })
      .catch(() => 0);
    if (!countdown) return;
    await page.waitForTimeout(Math.min(Math.max(countdown * 1000, 500), 1_500));
  }
}

async function maybeClickContinue(page: Page, signal: AbortSignal) {
  throwIfAborted(signal);
  const candidates = page.locator(
    'button:not([disabled]), input[type="button"]:not([disabled]), input[type="submit"]:not([disabled]), a',
  );
  const count = await candidates.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 20); index += 1) {
    const candidate = candidates.nth(index);
    const text = (await candidate.innerText().catch(() => "")).trim();
    if (!/^(continue|proceed|generate link|show links?)$/i.test(text)) continue;
    await candidate.click({ timeout: 750 }).catch(() => undefined);
    await page.waitForTimeout(250);
    return;
  }
}

async function snapshotPage(page: Page): Promise<PageSnapshot> {
  return page.evaluate((maxText) => {
    const items: PageItem[] = [];
    const elements = Array.from(
      document.querySelectorAll<HTMLElement>(
        "a,video,source,track,iframe,[data-src],[data-url],[data-href],[data-file]",
      ),
    );
    for (const element of elements) {
      const attributes = [
        "href",
        "src",
        "data-src",
        "data-url",
        "data-href",
        "data-file",
        "data-video",
      ];
      const label = (
        element.parentElement?.innerText ??
        element.innerText ??
        element.textContent ??
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);
      for (const attribute of attributes) {
        const value = element.getAttribute(attribute);
        if (value) items.push({ url: value, label, kind: "element" });
      }
    }
    for (const script of Array.from(document.scripts)) {
      const text = script.textContent ?? "";
      if (text) items.push({ url: text.slice(0, maxText), label: "", kind: "script" });
    }
    return {
      title:
        document.querySelector('meta[property="og:title"]')?.getAttribute("content") ??
        document.title ??
        "",
      items,
      bodyText: (document.body?.innerText ?? "").slice(0, maxText),
    };
  }, MAX_PAGE_TEXT);
}

function buildResolution(
  input: ResolveInput,
  targetUrl: string,
  snapshot: PageSnapshot,
): Omit<ResolveResult, "execution_time_ms"> {
  const pageUrl = new URL(targetUrl);
  const rawItems: PageItem[] = [
    { url: targetUrl, label: input.title ?? snapshot.title, kind: "element" },
    ...snapshot.items,
  ];
  const resolvedItems = rawItems
    .flatMap((item) => extractUrls(item, pageUrl))
    .filter((item) => !isPrivateOrLocalUrl(item.url));

  const subtitles = dedupeSubtitles(
    resolvedItems
      .filter((item) => SUBTITLE_EXTENSIONS.test(item.url))
      .map((item) => ({
        lang: detectSubtitleLanguage(item.label) ?? "Unknown",
        url: item.url,
      })),
  );
  const streams = dedupeStreams(
    resolvedItems
      .filter((item) => !SUBTITLE_EXTENSIONS.test(item.url))
      .filter((item) => isMediaCandidate(item.url, item.label))
      .map((item) => toResolvedStream(item, pageUrl, subtitles)),
  );

  if (streams.length === 0) {
    throw new ResolverError(
      "No direct media stream was found on the target page.",
      404,
      "no_streams_found",
    );
  }

  const title = cleanTitle(input.title ?? snapshot.title ?? pageUrl.hostname);
  const seasons = buildSeasons(streams, resolvedItems);
  const result: Omit<ResolveResult, "execution_time_ms"> = {
    title,
    streams,
  };
  if (input.tmdb_id) result.tmdb_id = input.tmdb_id;
  if (seasons.length > 0) result.seasons = seasons;
  return result;
}

function extractUrls(item: PageItem, pageUrl: URL): PageItem[] {
  const matches =
    item.kind === "script"
      ? item.url.match(/(?:https?:)?\/\/[^\s"'`<>\\]+/gi) ?? []
      : [item.url];
  return matches
    .map((rawUrl) => {
      const trimmed = rawUrl
        .replace(/&amp;/g, "&")
        .replace(/[),.;]+$/g, "");
      try {
        const url = new URL(trimmed, pageUrl);
        if (!["http:", "https:"].includes(url.protocol)) return undefined;
        return { ...item, url: url.toString() };
      } catch {
        return undefined;
      }
    })
    .filter((value): value is PageItem => Boolean(value));
}

function isMediaCandidate(url: string, label: string) {
  if (MEDIA_EXTENSIONS.test(url)) return true;
  return /(?:stream|download|play|video|episode|movie|film|480p|720p|1080p|2160p|4k|dual[\s-]?audio)/i.test(
    `${url} ${label}`,
  );
}

function toResolvedStream(
  item: PageItem,
  pageUrl: URL,
  subtitles: Subtitle[],
): ResolvedStream {
  const candidateUrl = new URL(item.url);
  const context = `${item.label} ${candidateUrl.pathname} ${candidateUrl.search}`;
  const quality = detectQuality(context);
  const audio = detectAudio(context);
  const matchingSubtitles = subtitles.filter((subtitle) =>
    subtitle.lang === "Unknown" ? true : context.toLowerCase().includes(subtitle.lang.toLowerCase()),
  );
  const stream: ResolvedStream = {
    quality,
    server: detectServer(item.label, candidateUrl, pageUrl),
    stream_url: candidateUrl.toString(),
    audio,
  };
  if (matchingSubtitles.length > 0) stream.subtitles = matchingSubtitles;
  const size = detectSize(context);
  if (size) stream.size = size;
  return stream;
}

function detectQuality(value: string) {
  if (/(?:2160p|4k|uhd)/i.test(value)) return "2160p";
  if (/(?:1080p|full[\s-]?hd)/i.test(value)) return "1080p";
  if (/(?:720p|hd)/i.test(value)) return "720p";
  if (/(?:480p|sd)/i.test(value)) return "480p";
  return "unknown";
}

function detectAudio(value: string) {
  const languages = KNOWN_LANGUAGES.filter((language) =>
    new RegExp(`\\b${language}\\b`, "i").test(value),
  );
  if (languages.length > 0) return languages;
  if (/dual[\s-]?audio|multi[\s-]?audio/i.test(value)) return ["Dual Audio"];
  return [];
}

function detectSubtitleLanguage(value: string) {
  return KNOWN_LANGUAGES.find((language) =>
    new RegExp(`\\b${language}\\b`, "i").test(value),
  );
}

function detectSize(value: string) {
  return value.match(/\b\d+(?:\.\d+)?\s*(?:GB|MB|TB)\b/i)?.[0];
}

function detectServer(label: string, candidateUrl: URL, pageUrl: URL) {
  const labelMatch = label.match(/\b[a-z][a-z0-9 -]{2,24}(?:cloud|stream|host)\b/i);
  if (labelMatch) return titleCase(labelMatch[0]);
  if (candidateUrl.hostname === pageUrl.hostname) return titleCase(pageUrl.hostname.split(".")[0]);
  return titleCase(candidateUrl.hostname.split(".")[0]);
}

function buildSeasons(streams: ResolvedStream[], items: PageItem[]) {
  const contextByUrl = new Map(
    items.map((item) => [item.url, `${item.label} ${item.url}`]),
  );
  const grouped = new Map<number, Map<number, ResolvedStream[]>>();
  for (const stream of streams) {
    const episode = parseEpisode(
      contextByUrl.get(stream.stream_url) ?? `${stream.stream_url} ${stream.server}`,
    );
    if (!episode) continue;
    const episodes = grouped.get(episode.season) ?? new Map();
    const current = episodes.get(episode.episode) ?? [];
    current.push(stream);
    episodes.set(episode.episode, current);
    grouped.set(episode.season, episodes);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .map(([season, episodes]) => ({
      season,
      episodes: [...episodes.entries()]
        .sort(([a], [b]) => a - b)
        .map(([episode, episodeStreams]) => ({ episode, streams: episodeStreams })),
    }));
}

function parseEpisode(value: string): EpisodeRef | undefined {
  const match = value.match(
    /\bS(?:eason)?\s*0?(\d{1,2})\s*[-_. ]?\s*E(?:pisode)?\s*0?(\d{1,3})\b/i,
  );
  if (!match) return undefined;
  return { season: Number(match[1]), episode: Number(match[2]) };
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

function dedupeSubtitles(subtitles: Subtitle[]) {
  const seen = new Set<string>();
  return subtitles.filter((subtitle) => {
    if (seen.has(subtitle.url)) return false;
    seen.add(subtitle.url);
    return true;
  });
}

function cleanTitle(value: string) {
  return value.replace(/\s+/g, " ").replace(/\s*[|–-]\s*[^|–-]+$/, "").trim().slice(0, 300);
}

function titleCase(value: string) {
  return value
    .replace(/\.[a-z]{2,}$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function assertSafeTarget(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ResolverError("url must be a valid absolute URL", 400, "invalid_url");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ResolverError("Only http and https URLs are supported", 400, "invalid_url");
  }
  if (url.username || url.password || isPrivateOrLocalUrl(value)) {
    throw new ResolverError("Private, local, and credential-bearing URLs are not allowed", 400, "unsafe_url");
  }
  const allowedHosts = (process.env["ALLOWED_SOURCE_HOSTS"] ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts.length > 0 && !allowedHosts.some((host) => hostMatches(url.hostname, host))) {
    throw new ResolverError("The target host is not in ALLOWED_SOURCE_HOSTS", 403, "source_not_allowed");
  }
}

function isPrivateOrLocalUrl(value: string) {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      hostname === "metadata.google.internal"
    ) {
      return true;
    }
    const parts = hostname.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
    const [first, second] = parts;
    return (
      first === 10 ||
      first === 127 ||
      first === 169 && second === 254 ||
      first === 172 && second >= 16 && second <= 31 ||
      first === 192 && second === 168 ||
      first === 0
    );
  } catch {
    return true;
  }
}

function hostMatches(hostname: string, allowedHost: string) {
  return hostname === allowedHost || hostname.endsWith(`.${allowedHost}`);
}

async function findManagedChromium() {
  const configured = process.env["BROWSER_EXECUTABLE_PATH"];
  if (configured) return configured;

  const systemChromium = await execFileAsync("which", ["chromium"])
    .then(({ stdout }) => stdout.trim())
    .catch(() => "");
  if (systemChromium) return systemChromium;

  const cacheRoots = [
    process.env["PLAYWRIGHT_BROWSERS_PATH"],
    path.resolve(process.cwd(), ".cache/ms-playwright"),
    path.resolve(process.cwd(), "../../.cache/ms-playwright"),
  ].filter((root): root is string => Boolean(root));

  for (const cacheRoot of cacheRoots) {
    const entries = await readdir(cacheRoot, { withFileTypes: true }).catch(() => undefined);
    if (!entries) continue;
    const chromiumDirs = entries
      .filter((entry) => entry.isDirectory() && /^chromium-\d/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const chromiumDir of chromiumDirs) {
      const executable = path.join(
        cacheRoot,
        chromiumDir,
        "chrome-linux64",
        "chrome",
      );
      if (await access(executable, constants.X_OK).then(() => true).catch(() => false)) {
        return executable;
      }
    }
  }
  return undefined;
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) {
    throw new ResolverError("Resolution was cancelled", 504, "resolution_timeout");
  }
}