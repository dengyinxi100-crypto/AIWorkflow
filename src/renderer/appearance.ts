export type ColorMode = "dark" | "light" | "system";
export type PaletteId = "ember" | "ocean" | "violet" | "forest";

export interface Appearance {
  mode: ColorMode;
  palette: PaletteId;
}

export const COLOR_MODES: { id: ColorMode; label: string; hint: string }[] = [
  { id: "dark", label: "深色", hint: "始终使用深色界面" },
  { id: "light", label: "浅色", hint: "始终使用浅色界面" },
  { id: "system", label: "跟随系统", hint: "跟随 Windows 的深浅色设置" },
];

export const PALETTES: { id: PaletteId; label: string; color: string }[] = [
  { id: "ember", label: "橙焰", color: "#ff7849" },
  { id: "ocean", label: "青蓝", color: "#35b7c9" },
  { id: "violet", label: "紫罗兰", color: "#a78bfa" },
  { id: "forest", label: "森绿", color: "#8fce6f" },
];

const STORAGE_KEY = "aiworkflow.appearance";
const DEFAULT_APPEARANCE: Appearance = { mode: "dark", palette: "ember" };
let mediaBound = false;

function systemPrefersLight(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: light)").matches;
}

function isMode(value: unknown): value is ColorMode {
  return value === "dark" || value === "light" || value === "system";
}

function isPalette(value: unknown): value is PaletteId {
  return value === "ember" || value === "ocean" || value === "violet" || value === "forest";
}

export function readAppearance(): Appearance {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    const parsed = JSON.parse(raw) as Partial<Appearance>;
    return {
      mode: isMode(parsed.mode) ? parsed.mode : DEFAULT_APPEARANCE.mode,
      palette: isPalette(parsed.palette) ? parsed.palette : DEFAULT_APPEARANCE.palette,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function resolvedTheme(mode: ColorMode): "dark" | "light" {
  if (mode === "system") return systemPrefersLight() ? "light" : "dark";
  return mode;
}

export function applyAppearance(value: Appearance): void {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme(value.mode);
  root.dataset.palette = value.palette;
}

export function updateAppearance(patch: Partial<Appearance>): Appearance {
  const next = { ...readAppearance(), ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 本地存储不可用时只应用本次会话
  }
  applyAppearance(next);
  return next;
}

/** 在 React 挂载前调用：应用已保存的配色，并监听系统深浅色切换 */
export function initAppearance(): void {
  const value = readAppearance();
  applyAppearance(value);
  if (mediaBound || typeof window === "undefined") return;
  mediaBound = true;
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const onChange = () => {
    if (readAppearance().mode === "system") applyAppearance(readAppearance());
  };
  media.addEventListener("change", onChange);
}
