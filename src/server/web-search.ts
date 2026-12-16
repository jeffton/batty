import { createWebProxy, fetchPublicPage, type WebNetworkPolicy } from "./web-network";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { Browser } from "patchright";
import { runWorker } from "./run-worker";
import type { WebParserJob } from "./web-parser";
import {
  discardSharedBrowser,
  getSharedBrowser,
  isClosedBrowserError,
  resetSharedBrowserStateForTests,
} from "./browser-runtime";

const PAGE_FETCH_TIMEOUT_MS = 15_000;
const BROWSER_SETTLE_TIMEOUT_MS = 3_000;
const BROWSER_FALLBACK_CONCURRENCY = 2;
const EXTRACTION_CONCURRENCY = 2;
const EXTRACTION_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const PAGE_TOO_LARGE = `Page exceeds the ${MAX_PAGE_BYTES / 1024 / 1024} MiB size limit`;
const parserUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./web-parser.ts" : "./web-parser.mjs",
  import.meta.url,
);

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const DEFAULT_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const DEFAULT_ACCEPT_LANGUAGE = "en-US,en;q=0.9";

export interface WebSearchOptions {
  apiKey: string;
  action: "search" | "content";
  query?: string;
  url?: string;
  count?: number;
  includeContent?: boolean;
  country?: string;
  freshness?: string;
}

export type WebSearchResultItem = {
  title: string;
  link: string;
  snippet: string;
  age: string;
  content?: string;
};

export interface WebSearchResult {
  text: string;
  details: {
    action: "search" | "content";
    query?: string;
    url?: string;
    count?: number;
    country?: string;
    freshness?: string;
    includeContent?: boolean;
    results?: WebSearchResultItem[];
    content?: string;
  };
}

type WebSearchTestOverrides = WebNetworkPolicy;
const DEFAULT_NETWORK_POLICY: WebNetworkPolicy = {};

export function resetWebSearchStateForTests(): void {
  resetSharedBrowserStateForTests();
}

function getMediaType(contentType: string | undefined): string | undefined {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() || undefined;
}

function isHtmlContentType(contentType: string | undefined): boolean {
  const mediaType = getMediaType(contentType);
  return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

function isPdfContentType(contentType: string | undefined): boolean {
  return getMediaType(contentType) === "application/pdf";
}

function isTextContentType(contentType: string | undefined): boolean {
  const mediaType = getMediaType(contentType);
  return (
    mediaType?.startsWith("text/") === true ||
    mediaType === "application/json" ||
    mediaType?.endsWith("+json") === true ||
    mediaType === "application/xml" ||
    mediaType?.endsWith("+xml") === true ||
    mediaType === "application/javascript" ||
    mediaType === "application/ecmascript" ||
    mediaType === "application/x-javascript" ||
    mediaType === "application/graphql" ||
    mediaType === "application/toml" ||
    mediaType === "application/sql" ||
    mediaType === "application/yaml" ||
    mediaType === "application/x-yaml" ||
    mediaType === "application/x-www-form-urlencoded"
  );
}

function formatUnsupportedContentType(contentType: string | undefined): string {
  return `(Unsupported content type: ${getMediaType(contentType) ?? "unknown"})`;
}

function errorMessage(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);
}

async function readBody(response: Response, pdf = false): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) {
    if (pdf) throw new Error("PDF response has no body");
    return new Uint8Array();
  }
  const limit = pdf ? MAX_PDF_BYTES : MAX_PAGE_BYTES;
  const tooLarge = pdf
    ? `PDF exceeds the ${MAX_PDF_BYTES / 1024 / 1024} MiB size limit`
    : PAGE_TOO_LARGE;
  if (
    !response.headers.has("content-encoding") &&
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body.cancel();
    throw new Error(tooLarge);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    byteLength += value.byteLength;
    if (byteLength > limit) {
      await reader.cancel();
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }

  const data = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const queue = new Set<() => void>();
  return async <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    if (active >= limit) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const cancel = () => {
        if (queue.delete(resolve)) reject(signal.reason);
      };
      queue.add(resolve);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await promise;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } else {
      active++;
    }

    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      const next = queue.values().next().value;
      if (next) {
        queue.delete(next);
        next();
      } else active--;
    }
  };
}

const withPageSlot = createConcurrencyLimiter(
  EXTRACTION_CONCURRENCY + BROWSER_FALLBACK_CONCURRENCY,
);
const withBrowserFallbackSlot = createConcurrencyLimiter(BROWSER_FALLBACK_CONCURRENCY);
const withExtractionSlot = createConcurrencyLimiter(EXTRACTION_CONCURRENCY);

type ParserResult<J extends WebParserJob> = J extends { kind: "brave" }
  ? WebSearchResultItem[]
  : J extends { kind: "html" }
    ? string | null
    : string;

function parse<J extends WebParserJob>(job: J, signal: AbortSignal): Promise<ParserResult<J>> {
  return withExtractionSlot(signal, async () => {
    const timeout = AbortSignal.timeout(EXTRACTION_TIMEOUT_MS);
    try {
      return await runWorker<ParserResult<J>>(
        parserUrl,
        {
          workerData: job,
          transferList: typeof job.data === "string" ? [] : [job.data.buffer],
          resourceLimits: {
            maxOldGenerationSizeMb: 192,
            maxYoungGenerationSizeMb: 32,
            stackSizeMb: 4,
          },
        },
        AbortSignal.any([signal, timeout]),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted)
        throw new Error(
          `${job.kind.toUpperCase()} extraction timed out after ${EXTRACTION_TIMEOUT_MS / 1000}s`,
        );
      throw error;
    }
  });
}

async function renderPage(
  url: string,
  deadline: AbortSignal,
  policy: WebSearchTestOverrides,
): Promise<string | Extract<WebParserJob, { kind: "html" | "text" }>> {
  const network = await createWebProxy(deadline, policy);
  try {
    for (let attempt = 0; ; attempt++) {
      let browser: Browser | undefined;
      let context: Awaited<ReturnType<Browser["newContext"]>> | undefined;
      const close = () => void context?.close().catch(() => {});
      try {
        deadline.throwIfAborted();
        browser = await getSharedBrowser();
        deadline.throwIfAborted();
        context = await browser.newContext({
          proxy: network.proxy,
          serviceWorkers: "block",
          userAgent: DEFAULT_USER_AGENT,
          locale: "en-US",
          extraHTTPHeaders: {
            Accept: DEFAULT_ACCEPT,
            "Accept-Language": DEFAULT_ACCEPT_LANGUAGE,
          },
        });
        deadline.throwIfAborted();
        deadline.addEventListener("abort", close, { once: true });

        const page = await context.newPage();
        page.setDefaultNavigationTimeout(PAGE_FETCH_TIMEOUT_MS);
        page.setDefaultTimeout(PAGE_FETCH_TIMEOUT_MS);

        await context.route("**/*", (route) => {
          const type = route.request().resourceType();
          return (
            ["image", "media", "font"].includes(type) ? route.abort() : route.continue()
          ).catch(() => {});
        });

        const response = await page.goto(url, { waitUntil: "domcontentloaded" });
        const contentType = response?.headers()["content-type"];

        if (isPdfContentType(contentType)) {
          return "Error: PDF text extraction is unavailable through the browser fallback";
        }
        if (!response || !isTextContentType(contentType))
          return formatUnsupportedContentType(contentType);
        if (!isHtmlContentType(contentType)) {
          await response.finished();
          const size = await page.evaluate(
            () =>
              (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)
                .decodedBodySize,
          );
          if (size > MAX_PAGE_BYTES) throw new Error(PAGE_TOO_LARGE);
          if (!size) {
            if (response.headers()["content-length"] === "0") return "";
            throw new Error("Cannot determine rendered response size");
          }
          const data = await response.body();
          if (data.byteLength > MAX_PAGE_BYTES) throw new Error(PAGE_TOO_LARGE);
          return { kind: "text", data: new Uint8Array(data) };
        }
        await page
          .waitForLoadState("networkidle", { timeout: BROWSER_SETTLE_TIMEOUT_MS })
          .catch(() => {});
        await page.waitForTimeout(250);
        const body = await page.evaluate((limit) => {
          const value = document.documentElement.outerHTML;
          return value.length > limit || new TextEncoder().encode(value).length > limit
            ? null
            : value;
        }, MAX_PAGE_BYTES);
        if (body === null) throw new Error(PAGE_TOO_LARGE);
        return { kind: "html", data: body, maxBytes: MAX_PAGE_BYTES, url: page.url() };
      } catch (error) {
        deadline.throwIfAborted();
        if (attempt === 0 && ((browser && !browser.isConnected()) || isClosedBrowserError(error))) {
          if (browser) await discardSharedBrowser(browser);
          continue;
        }
        throw error;
      } finally {
        deadline.removeEventListener("abort", close);
        await context?.close().catch(() => {});
      }
    }
  } finally {
    network.close();
  }
}

async function fetchPageViaBrowser(
  url: string,
  signal: AbortSignal,
  policy: WebSearchTestOverrides,
): Promise<string> {
  const job = await withBrowserFallbackSlot(signal, () => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)]);
    return awaitWithContext(
      renderPage(url, deadline, policy),
      withAbortSignal(deadline, BACKGROUND_CONTEXT),
    );
  });
  if (typeof job === "string") return job;
  const content = await parse(job, signal);
  if (content === null) throw new Error("Unusable rendered content");
  return content;
}

function fetchPageContent(url: string, signal: AbortSignal, policy: WebSearchTestOverrides) {
  return withPageSlot(signal, () => loadPage(url, signal, policy));
}

async function loadPage(
  url: string,
  signal: AbortSignal,
  policy: WebSearchTestOverrides,
): Promise<string> {
  let browserReason: string;
  let targetUrl = url;
  try {
    const response = await fetchPublicPage(
      url,
      {
        "User-Agent": DEFAULT_USER_AGENT,
        Accept: DEFAULT_ACCEPT,
        "Accept-Language": DEFAULT_ACCEPT_LANGUAGE,
      },
      AbortSignal.any([signal, AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)]),
      policy,
    );
    targetUrl = response.url || url;

    const contentType = response.headers.get("content-type") ?? undefined;
    if (!response.ok) {
      await response.body?.cancel();
      browserReason = `(HTTP ${response.status}: ${response.statusText || "Unknown"})`;
      if (![401, 403, 429].includes(response.status)) return browserReason;
    } else if (isPdfContentType(contentType)) {
      try {
        return await parse({ kind: "pdf", data: await readBody(response, true) }, signal);
      } catch (error) {
        signal.throwIfAborted();
        return `Error: Failed to extract PDF content: ${errorMessage(error)}`;
      }
    } else if (isTextContentType(contentType)) {
      const data = await readBody(response);
      if (!isHtmlContentType(contentType)) return await parse({ kind: "text", data }, signal);
      const content = await parse(
        { kind: "html", data, url: response.url || url, maxBytes: MAX_PAGE_BYTES },
        signal,
      );
      if (content !== null) return content;
      browserReason = "Could not extract readable content from this page.";
    } else {
      await response.body?.cancel();
      return formatUnsupportedContentType(contentType);
    }
  } catch (error) {
    signal.throwIfAborted();
    return `Error: ${errorMessage(error)}`;
  }

  try {
    return await fetchPageViaBrowser(targetUrl, signal, policy);
  } catch (error) {
    signal.throwIfAborted();
    return `${browserReason}\nBrowser fallback failed: ${errorMessage(error)}`;
  }
}

async function fetchBraveResults(
  apiKey: string,
  query: string,
  count: number,
  country: string,
  signal: AbortSignal,
  freshness?: string,
): Promise<WebSearchResultItem[]> {
  const params = new URLSearchParams({
    q: query,
    count: String(count),
    country,
  });

  if (freshness) {
    params.append("freshness", freshness);
  }

  const response = await fetch(
    `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
    {
      signal: AbortSignal.any([signal, AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)]),
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": apiKey,
      },
    },
  );

  const data = await readBody(response);
  if (!response.ok) {
    const errorText = await parse({ kind: "text", data }, signal);
    throw new Error(`HTTP ${response.status}: ${response.statusText}\n${errorText}`);
  }
  return parse({ kind: "brave", data, count }, signal);
}

function formatSearchResults(results: WebSearchResultItem[]): string {
  if (results.length === 0) {
    return "No results found.";
  }

  return results
    .map((result, index) => {
      const lines = [
        `--- Result ${index + 1} ---`,
        `Title: ${result.title}`,
        `Link: ${result.link}`,
        ...(result.age ? [`Age: ${result.age}`] : []),
        `Snippet: ${result.snippet}`,
        ...(typeof result.content === "string" ? [`Content:\n${result.content}`] : []),
      ];
      return `${lines.join("\n")}\n`;
    })
    .join("\n");
}

async function executeWebSearch(
  options: WebSearchOptions,
  signal: AbortSignal,
  policy: WebSearchTestOverrides,
): Promise<WebSearchResult> {
  signal.throwIfAborted();
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error(
      "Missing Brave Search API key. Set braveSearchKey in <batty-root>/.batty/options.json.",
    );
  }

  if (options.action === "content") {
    const url = options.url?.trim();
    if (!url) {
      throw new Error("url is required for web_search content");
    }
    const content = await fetchPageContent(url, signal, policy);
    return {
      text: content,
      details: {
        action: "content",
        url,
        content,
      },
    };
  }

  const query = options.query?.trim();
  if (!query) {
    throw new Error("query is required for web_search search");
  }

  const count = Math.min(Math.max(Math.floor(options.count ?? 5), 1), 20);
  const country = (options.country?.trim() || "US").toUpperCase();
  const freshness = options.freshness?.trim() || undefined;
  const includeContent = Boolean(options.includeContent);
  const results = await withPageSlot(signal, () =>
    fetchBraveResults(apiKey, query, count, country, signal, freshness),
  );

  if (includeContent) {
    await Promise.all(
      results.map(async (result) => {
        result.content = await fetchPageContent(result.link, signal, policy);
      }),
    );
  }

  return {
    text: formatSearchResults(results),
    details: {
      action: "search",
      query,
      count,
      country,
      ...(freshness ? { freshness } : {}),
      includeContent,
      results,
    },
  };
}

export function runWebSearch(
  options: WebSearchOptions,
  signal = new AbortController().signal,
): Promise<WebSearchResult> {
  return executeWebSearch(options, signal, DEFAULT_NETWORK_POLICY);
}

export function runWebSearchForTests(
  options: WebSearchOptions,
  signal = new AbortController().signal,
  overrides: WebSearchTestOverrides = {},
): Promise<WebSearchResult> {
  return executeWebSearch(options, signal, overrides);
}
