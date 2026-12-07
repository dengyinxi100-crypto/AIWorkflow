import type { ApiProvider, SearchProvider } from "./types";

export const API_PROVIDER_LABELS: Record<ApiProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  custom: "自定义兼容接口",
};

export const SEARCH_PROVIDER_LABELS: Record<SearchProvider, string> = {
  tavily: "Tavily",
  serper: "Serper.dev",
  bing: "Bing Search",
  puppeteer: "无头爬虫（Playwright）",
};

export const DEFAULT_BASE_URLS: Record<ApiProvider, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  deepseek: "https://api.deepseek.com",
  custom: "",
};
