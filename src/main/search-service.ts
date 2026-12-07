import { chromium, type Browser } from "playwright-core";
import type {
  PageFetchResult,
  SearchCredentials,
  SearchResult,
  SearchRunResult,
} from "../shared/types";
import { validatePublicHttpUrl } from "../shared/validation";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const MAX_PAGE_CHARS = 12_000;
const FETCH_TIMEOUT_MS = 30_000;

export interface SearchDeps {
  fetchImpl?: typeof fetch;
  crawler?: (query: string, maxResults: number) => Promise<SearchResult[]>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clean(results: SearchResult[], maxResults: number): SearchResult[] {
  const seen = new Set<string>();
  const output: SearchResult[] = [];
  for (const result of results) {
    if (!result.url || seen.has(result.url)) continue;
    seen.add(result.url);
    output.push({ title: result.title || result.url, url: result.url, snippet: result.snippet.slice(0, 600) });
    if (output.length >= maxResults) break;
  }
  return output;
}

export function parseTavily(payload: unknown, maxResults: number): SearchResult[] {
  const results = asRecord(payload)?.results;
  if (!Array.isArray(results)) return [];
  return clean(
    results.flatMap((item) => {
      const record = asRecord(item);
      return record && textOf(record.url)
        ? [{ title: textOf(record.title), url: textOf(record.url), snippet: textOf(record.content) }]
        : [];
    }),
    maxResults,
  );
}

export function parseSerper(payload: unknown, maxResults: number): SearchResult[] {
  const organic = asRecord(payload)?.organic;
  if (!Array.isArray(organic)) return [];
  return clean(
    organic.flatMap((item) => {
      const record = asRecord(item);
      return record && textOf(record.link)
        ? [{ title: textOf(record.title), url: textOf(record.link), snippet: textOf(record.snippet) }]
        : [];
    }),
    maxResults,
  );
}

export function parseBing(payload: unknown, maxResults: number): SearchResult[] {
  const values = asRecord(asRecord(payload)?.webPages)?.value;
  if (!Array.isArray(values)) return [];
  return clean(
    values.flatMap((item) => {
      const record = asRecord(item);
      return record && textOf(record.url)
        ? [{ title: textOf(record.name), url: textOf(record.url), snippet: textOf(record.snippet) }]
        : [];
    }),
    maxResults,
  );
}

export async function launchBrowser(): Promise<Browser> {
  const attempts: Array<{ channel?: "msedge" | "chrome" }> = [{}, { channel: "msedge" }, { channel: "chrome" }];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await chromium.launch({ headless: true, timeout: 20_000, ...attempt });
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法启动无头浏览器，请安装 Chromium、Edge 或 Chrome：${lastError instanceof Error ? lastError.message : "未知错误"}`);
}

async function withPage<T>(callback: (page: import("playwright-core").Page) => Promise<T>): Promise<T> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT, locale: "zh-CN" });
    const page = await context.newPage();
    try {
      return await callback(page);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

export async function crawlSearch(query: string, maxResults: number): Promise<SearchResult[]> {
  return withPage(async (page) => {
    const results: SearchResult[] = [];
    const starts = [1, 11, 21].slice(0, Math.min(3, Math.ceil(maxResults / 10) + 1));
    for (const first of starts) {
      if (results.length >= maxResults) break;
      await page.goto(`https://www.bing.com/search?q=${encodeURIComponent(query)}&first=${first}&setlang=zh-hans`, {
        waitUntil: "domcontentloaded",
        timeout: FETCH_TIMEOUT_MS,
      });
      results.push(
        ...(await page.$$eval("li.b_algo", (items) =>
          items.map((item) => {
            const anchor = item.querySelector("h2 a");
            return {
              title: anchor?.textContent?.trim() ?? "",
              url: anchor?.getAttribute("href") ?? "",
              snippet: item.querySelector(".b_caption p, .b_lineclamp2, p")?.textContent?.trim() ?? "",
            };
          }),
        )),
      );
      if (results.length === 0) break;
    }
    if (results.length > 0) return clean(results, maxResults);

    await page.goto(`https://www.baidu.com/s?wd=${encodeURIComponent(query)}`, {
      waitUntil: "domcontentloaded",
      timeout: FETCH_TIMEOUT_MS,
    });
    const baidu = await page.$$eval("h3 a", (items) =>
      items.flatMap((anchor) => {
        const href = anchor.getAttribute("href") ?? "";
        const title = anchor.textContent?.trim() ?? "";
        if (!href || !title) return [];
        const container = anchor.closest(".result, .c-container");
        const snippet = container?.textContent?.replace(title, "").trim().slice(0, 400) ?? "";
        return [{ title, url: href, snippet }];
      }),
    );
    return clean(baidu, maxResults);
  });
}

async function requestJson(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`搜索服务返回 HTTP ${response.status}，请检查 API Key、额度与网络`);
  }
  return response.json();
}

export async function runSearch(query: string, credentials: SearchCredentials, deps: SearchDeps = {}): Promise<SearchRunResult> {
  const startedAt = Date.now();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = { query, latencyMs: 0 };
  try {
    if (credentials.provider === "puppeteer") {
      const results = deps.crawler ? await deps.crawler(query, credentials.maxResults) : await crawlSearch(query, credentials.maxResults);
      return { ...base, ok: true, provider: "puppeteer", mode: "crawler", results, latencyMs: Date.now() - startedAt };
    }
    if (!credentials.apiKey) throw new Error("当前搜索引擎缺少 API Key，请先在设置中填写");

    let results: SearchResult[] = [];
    if (credentials.provider === "tavily") {
      const payload = await requestJson("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.apiKey}` },
        body: JSON.stringify({ query, max_results: credentials.maxResults, include_answer: false }),
      }, fetchImpl);
      results = parseTavily(payload, credentials.maxResults);
    } else if (credentials.provider === "serper") {
      const payload = await requestJson("https://google.serper.dev/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-KEY": credentials.apiKey },
        body: JSON.stringify({ q: query, num: credentials.maxResults }),
      }, fetchImpl);
      results = parseSerper(payload, credentials.maxResults);
    } else {
      const url = new URL("https://api.bing.microsoft.com/v7.0/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(credentials.maxResults));
      url.searchParams.set("mkt", "zh-CN");
      const payload = await requestJson(url.toString(), { headers: { "Ocp-Apim-Subscription-Key": credentials.apiKey } }, fetchImpl);
      results = parseBing(payload, credentials.maxResults);
    }
    if (results.length === 0) throw new Error("搜索服务正常响应，但没有解析到结果");
    return { ...base, ok: true, provider: credentials.provider, mode: "api", results, latencyMs: Date.now() - startedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : "搜索失败";
    const safe = credentials.apiKey ? message.split(credentials.apiKey).join("[已隐藏]") : message;
    return { ...base, ok: false, provider: credentials.provider, mode: credentials.provider === "puppeteer" ? "crawler" : "api", results: [], error: safe, latencyMs: Date.now() - startedAt };
  }
}

export async function fetchPageText(url: string): Promise<PageFetchResult> {
  const startedAt = Date.now();
  const safeUrl = validatePublicHttpUrl(url);
  try {
    const { title, text } = await withPage(async (page) => {
      await page.goto(safeUrl, { waitUntil: "domcontentloaded", timeout: FETCH_TIMEOUT_MS });
      return { title: await page.title(), text: await page.locator("body").innerText({ timeout: 10_000 }) };
    });
    const normalized = text.replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return {
      ok: true,
      url: safeUrl,
      title: title.trim() || safeUrl,
      text: normalized.slice(0, MAX_PAGE_CHARS),
      truncated: normalized.length > MAX_PAGE_CHARS,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      url: safeUrl,
      title: "",
      text: "",
      truncated: false,
      error: error instanceof Error ? error.message : "网页抓取失败",
      latencyMs: Date.now() - startedAt,
    };
  }
}
