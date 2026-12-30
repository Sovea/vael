import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { syncThemeColorMeta } from "./pwa.js";
import type { ResolvedTheme } from "./theme.js";

/**
 * Vael L2 Parametric Palette Engine
 *
 * Three-tier token architecture:
 *   1. Seed recipe (curated preset ID or custom OKLCH seed)
 *   2. Deterministic OKLCH -> sRGB derivation with WCAG AA contrast guardrails
 *   3. Semantic CSS custom properties injected cleanly on `:root`
 */

export type PalettePresetId = "velvet" | "prism" | "atelier" | "jade" | "mono";
export type PaletteId = PalettePresetId | "custom";
export type PaletteHarmony = "analogous" | "cool-split" | "warm-gold" | "monochrome";
export type PaletteChroma = "muted" | "balanced" | "vivid";
export type PaletteTint = "neutral" | "subtle" | "rich";

export interface CustomPaletteSeed {
  hue: number;
  harmony: PaletteHarmony;
  chroma: PaletteChroma;
  tint: PaletteTint;
}

export interface PalettePreference {
  id: PaletteId;
  custom: CustomPaletteSeed;
}

export interface PaletteModeColors {
  bgCanvas: string;
  bgRail: string;
  bgSurface: string;
  bgSurfaceHover: string;
  bgSurfaceRaised: string;
  bgInput: string;
  bgCode: string;
  bgUserTurn: string;
  bgTaskSelected: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  borderHairline: string;
  borderSubtle: string;
  borderStrong: string;
  ctaBg: string;
  ctaFg: string;
  ctaHover: string;
  ctaDisabledBg: string;
  ctaDisabledFg: string;
  theme: string;
  companion: string;
  semOk: string;
  semWarn: string;
  semErr: string;
  semClosed: string;
  shimmerBase: string;
  shimmerPeak: string;
}

export interface CuratedPalettePreset {
  id: PalettePresetId;
  name: string;
  fullName: string;
  subtitle: string;
  seed: CustomPaletteSeed;
  dark: PaletteModeColors;
  light: PaletteModeColors;
}

export interface QuickHueAnchor {
  name: string;
  hue: number;
  hex: string;
}

export const PALETTE_STORAGE_KEY = "vael.palette.v1";
export const PALETTE_BOOT_CACHE_KEY = "vael.palette.boot.v1";

export const DEFAULT_CUSTOM_SEED: CustomPaletteSeed = {
  hue: 268,
  harmony: "analogous",
  chroma: "balanced",
  tint: "subtle",
};

export const DEFAULT_PALETTE_PREFERENCE: PalettePreference = {
  id: "velvet",
  custom: { ...DEFAULT_CUSTOM_SEED },
};

export const QUICK_HUE_ANCHORS: readonly QuickHueAnchor[] = [
  { name: "Indigo", hue: 268, hex: "#8287F7" },
  { name: "Sapphire", hue: 250, hex: "#76A4FA" },
  { name: "Cyan", hue: 204, hex: "#54C1D4" },
  { name: "Jade", hue: 162, hex: "#4BB88A" },
  { name: "Champagne", hue: 78, hex: "#D6A34D" },
  { name: "Coral", hue: 34, hex: "#EE7257" },
  { name: "Rose", hue: 356, hex: "#EC6E9B" },
  { name: "Orchid", hue: 304, hex: "#BF85FA" },
];

export const CURATED_PALETTE_PRESETS: Record<PalettePresetId, CuratedPalettePreset> = {
  velvet: {
    id: "velvet",
    name: "Velvet",
    fullName: "Velvet Spectrum",
    subtitle: "Default · Indigo & Lavender",
    seed: { hue: 268, harmony: "analogous", chroma: "balanced", tint: "subtle" },
    dark: {
      bgCanvas: "#0E0F14",
      bgRail: "#14151C",
      bgSurface: "#1A1B24",
      bgSurfaceHover: "#21222F",
      bgSurfaceRaised: "#292A3A",
      bgInput: "#12131A",
      bgCode: "#12131A",
      bgUserTurn: "#171822",
      bgTaskSelected: "#20212E",
      textPrimary: "#F3F2FC",
      textSecondary: "#A2A0B8",
      textMuted: "#6D6B85",
      borderHairline: "rgba(242, 240, 255, 0.065)",
      borderSubtle: "rgba(242, 240, 255, 0.105)",
      borderStrong: "rgba(242, 240, 255, 0.19)",
      ctaBg: "#F3F2FC",
      ctaFg: "#0E0F14",
      ctaHover: "#FFFFFF",
      ctaDisabledBg: "#21222F",
      ctaDisabledFg: "#6D6B85",
      theme: "#8287F7",
      companion: "#B38CFA",
      semOk: "#4EC49C",
      semWarn: "#F0A73A",
      semErr: "#EB6B7D",
      semClosed: "#76748C",
      shimmerBase: "#AAA8C2",
      shimmerPeak: "#F7F6FF",
    },
    light: {
      bgCanvas: "#FDFDFF",
      bgRail: "#F4F4FA",
      bgSurface: "#FFFFFF",
      bgSurfaceHover: "#EAE8F6",
      bgSurfaceRaised: "#DFDCF0",
      bgInput: "#FFFFFF",
      bgCode: "#F7F6FC",
      bgUserTurn: "#F3F2FA",
      bgTaskSelected: "#FFFFFF",
      textPrimary: "#151422",
      textSecondary: "#585572",
      textMuted: "#8A86A3",
      borderHairline: "rgba(22, 18, 42, 0.065)",
      borderSubtle: "rgba(22, 18, 42, 0.1)",
      borderStrong: "rgba(22, 18, 42, 0.19)",
      ctaBg: "#151422",
      ctaFg: "#FFFFFF",
      ctaHover: "#29263E",
      ctaDisabledBg: "#EFEFF5",
      ctaDisabledFg: "#9F9CB2",
      theme: "#4F46E5",
      companion: "#784BF2",
      semOk: "#177F5D",
      semWarn: "#C26D0A",
      semErr: "#C9384D",
      semClosed: "#706D85",
      shimmerBase: "#585572",
      shimmerPeak: "#151422",
    },
  },
  prism: {
    id: "prism",
    name: "Prism",
    fullName: "Nocturne Prism",
    subtitle: "Indigo & Glacier Cyan",
    seed: { hue: 266, harmony: "cool-split", chroma: "balanced", tint: "subtle" },
    dark: {
      bgCanvas: "#0F1014",
      bgRail: "#14151B",
      bgSurface: "#1A1C24",
      bgSurfaceHover: "#21242E",
      bgSurfaceRaised: "#282C38",
      bgInput: "#121319",
      bgCode: "#121319",
      bgUserTurn: "#171921",
      bgTaskSelected: "#20222C",
      textPrimary: "#F1F3FA",
      textSecondary: "#9EA4B8",
      textMuted: "#697085",
      borderHairline: "rgba(238, 241, 252, 0.065)",
      borderSubtle: "rgba(238, 241, 252, 0.105)",
      borderStrong: "rgba(238, 241, 252, 0.19)",
      ctaBg: "#F1F3FA",
      ctaFg: "#0F1014",
      ctaHover: "#FFFFFF",
      ctaDisabledBg: "#21242E",
      ctaDisabledFg: "#697085",
      theme: "#8185F8",
      companion: "#56C4D4",
      semOk: "#4CC395",
      semWarn: "#EEA43C",
      semErr: "#EB6D7B",
      semClosed: "#72788C",
      shimmerBase: "#A6ACBF",
      shimmerPeak: "#F6F8FF",
    },
    light: {
      bgCanvas: "#FCFCFE",
      bgRail: "#F3F4F8",
      bgSurface: "#FFFFFF",
      bgSurfaceHover: "#E8ECF5",
      bgSurfaceRaised: "#DCE2EE",
      bgInput: "#FFFFFF",
      bgCode: "#F5F7FB",
      bgUserTurn: "#F2F4F9",
      bgTaskSelected: "#FFFFFF",
      textPrimary: "#141722",
      textSecondary: "#565D73",
      textMuted: "#868EA5",
      borderHairline: "rgba(18, 22, 36, 0.065)",
      borderSubtle: "rgba(18, 22, 36, 0.1)",
      borderStrong: "rgba(18, 22, 36, 0.19)",
      ctaBg: "#141722",
      ctaFg: "#FFFFFF",
      ctaHover: "#272C3E",
      ctaDisabledBg: "#EEF0F5",
      ctaDisabledFg: "#9DA3B5",
      theme: "#4F46E5",
      companion: "#0B7A8A",
      semOk: "#187E5B",
      semWarn: "#BF6B0A",
      semErr: "#CC3B4A",
      semClosed: "#6C7285",
      shimmerBase: "#565D73",
      shimmerPeak: "#141722",
    },
  },
  atelier: {
    id: "atelier",
    name: "Atelier",
    fullName: "Atelier Ink",
    subtitle: "Indigo & Satin Gold",
    seed: { hue: 268, harmony: "warm-gold", chroma: "balanced", tint: "subtle" },
    dark: {
      bgCanvas: "#101013",
      bgRail: "#151519",
      bgSurface: "#1B1B20",
      bgSurfaceHover: "#222228",
      bgSurfaceRaised: "#292931",
      bgInput: "#131317",
      bgCode: "#131317",
      bgUserTurn: "#18181D",
      bgTaskSelected: "#212127",
      textPrimary: "#F3F2F6",
      textSecondary: "#A4A2AE",
      textMuted: "#6E6D7A",
      borderHairline: "rgba(244, 243, 248, 0.065)",
      borderSubtle: "rgba(244, 243, 248, 0.105)",
      borderStrong: "rgba(244, 243, 248, 0.19)",
      ctaBg: "#F3F2F6",
      ctaFg: "#101013",
      ctaHover: "#FFFFFF",
      ctaDisabledBg: "#222228",
      ctaDisabledFg: "#6E6D7A",
      theme: "#868DF5",
      companion: "#D6A34D",
      semOk: "#4DBB92",
      semWarn: "#E5A03E",
      semErr: "#E26A6F",
      semClosed: "#767582",
      shimmerBase: "#ABA9B6",
      shimmerPeak: "#F8F7FB",
    },
    light: {
      bgCanvas: "#FAF9FB",
      bgRail: "#F2F1F5",
      bgSurface: "#FFFFFF",
      bgSurfaceHover: "#EAE8F0",
      bgSurfaceRaised: "#DFDCE7",
      bgInput: "#FFFFFF",
      bgCode: "#F6F5F9",
      bgUserTurn: "#F1F0F5",
      bgTaskSelected: "#FFFFFF",
      textPrimary: "#16151C",
      textSecondary: "#5B5968",
      textMuted: "#8B8898",
      borderHairline: "rgba(22, 20, 30, 0.065)",
      borderSubtle: "rgba(22, 20, 30, 0.1)",
      borderStrong: "rgba(22, 20, 30, 0.19)",
      ctaBg: "#16151C",
      ctaFg: "#FFFFFF",
      ctaHover: "#2B2936",
      ctaDisabledBg: "#EFEFF3",
      ctaDisabledFg: "#A09EAE",
      theme: "#4B46DC",
      companion: "#8F651C",
      semOk: "#1F7354",
      semWarn: "#B86614",
      semErr: "#C23E3B",
      semClosed: "#706E7D",
      shimmerBase: "#5B5968",
      shimmerPeak: "#16151C",
    },
  },
  jade: {
    id: "jade",
    name: "Jade",
    fullName: "Mineral Jade",
    subtitle: "Botanical Pine & Teal",
    seed: { hue: 162, harmony: "analogous", chroma: "balanced", tint: "subtle" },
    dark: {
      bgCanvas: "#0F1211",
      bgRail: "#141816",
      bgSurface: "#1A201D",
      bgSurfaceHover: "#212824",
      bgSurfaceRaised: "#28312C",
      bgInput: "#121614",
      bgCode: "#121614",
      bgUserTurn: "#171C1A",
      bgTaskSelected: "#202723",
      textPrimary: "#F0F5F2",
      textSecondary: "#9DAEA6",
      textMuted: "#687870",
      borderHairline: "rgba(238, 246, 242, 0.065)",
      borderSubtle: "rgba(238, 246, 242, 0.105)",
      borderStrong: "rgba(238, 246, 242, 0.19)",
      ctaBg: "#F0F5F2",
      ctaFg: "#0F1211",
      ctaHover: "#FFFFFF",
      ctaDisabledBg: "#212824",
      ctaDisabledFg: "#687870",
      theme: "#4BB88A",
      companion: "#6EC7C0",
      semOk: "#4EC49C",
      semWarn: "#EDA840",
      semErr: "#E56D72",
      semClosed: "#6F7E77",
      shimmerBase: "#A4B5AD",
      shimmerPeak: "#F6FBF8",
    },
    light: {
      bgCanvas: "#FBFCFB",
      bgRail: "#F2F5F3",
      bgSurface: "#FFFFFF",
      bgSurfaceHover: "#E5EEE9",
      bgSurfaceRaised: "#D9E5DF",
      bgInput: "#FFFFFF",
      bgCode: "#F4F7F5",
      bgUserTurn: "#F1F5F3",
      bgTaskSelected: "#FFFFFF",
      textPrimary: "#141C18",
      textSecondary: "#54635C",
      textMuted: "#84948C",
      borderHairline: "rgba(18, 28, 23, 0.065)",
      borderSubtle: "rgba(18, 28, 23, 0.1)",
      borderStrong: "rgba(18, 28, 23, 0.19)",
      ctaBg: "#141C18",
      ctaFg: "#FFFFFF",
      ctaHover: "#26332D",
      ctaDisabledBg: "#EDF1EF",
      ctaDisabledFg: "#9AA7A0",
      theme: "#156D4F",
      companion: "#137874",
      semOk: "#177F5D",
      semWarn: "#B86A0E",
      semErr: "#C43B46",
      semClosed: "#6B7872",
      shimmerBase: "#54635C",
      shimmerPeak: "#141C18",
    },
  },
  mono: {
    id: "mono",
    name: "Mono",
    fullName: "Pure Monochrome",
    subtitle: "Paper & Ink Only",
    seed: { hue: 268, harmony: "monochrome", chroma: "muted", tint: "neutral" },
    dark: {
      bgCanvas: "#101011",
      bgRail: "#151517",
      bgSurface: "#1B1B1E",
      bgSurfaceHover: "#222226",
      bgSurfaceRaised: "#2A2A2F",
      bgInput: "#131315",
      bgCode: "#131315",
      bgUserTurn: "#18181B",
      bgTaskSelected: "#222226",
      textPrimary: "#F3F3F6",
      textSecondary: "#A2A2AC",
      textMuted: "#6E6E78",
      borderHairline: "rgba(244, 244, 248, 0.065)",
      borderSubtle: "rgba(244, 244, 248, 0.105)",
      borderStrong: "rgba(244, 244, 248, 0.19)",
      ctaBg: "#F3F3F6",
      ctaFg: "#101011",
      ctaHover: "#FFFFFF",
      ctaDisabledBg: "#222226",
      ctaDisabledFg: "#6E6E78",
      theme: "#F3F3F6",
      companion: "#B5B5C2",
      semOk: "#4EC49C",
      semWarn: "#F0A73A",
      semErr: "#EB6B7D",
      semClosed: "#767680",
      shimmerBase: "#AAAAB4",
      shimmerPeak: "#FFFFFF",
    },
    light: {
      bgCanvas: "#FCFCFC",
      bgRail: "#F3F3F4",
      bgSurface: "#FFFFFF",
      bgSurfaceHover: "#EAEAEF",
      bgSurfaceRaised: "#DFDFE6",
      bgInput: "#FFFFFF",
      bgCode: "#F5F5F6",
      bgUserTurn: "#F2F2F3",
      bgTaskSelected: "#FFFFFF",
      textPrimary: "#151518",
      textSecondary: "#5A5A63",
      textMuted: "#8B8B94",
      borderHairline: "rgba(20, 20, 24, 0.065)",
      borderSubtle: "rgba(20, 20, 24, 0.1)",
      borderStrong: "rgba(20, 20, 24, 0.19)",
      ctaBg: "#151518",
      ctaFg: "#FFFFFF",
      ctaHover: "#2B2B30",
      ctaDisabledBg: "#EFEFF1",
      ctaDisabledFg: "#A0A0A8",
      theme: "#151518",
      companion: "#52525C",
      semOk: "#177F5D",
      semWarn: "#C26D0A",
      semErr: "#C9384D",
      semClosed: "#6F6F78",
      shimmerBase: "#5A5A63",
      shimmerPeak: "#151518",
    },
  },
};

export const PALETTE_PRESET_ORDER: readonly PalettePresetId[] = [
  "velvet",
  "prism",
  "atelier",
  "jade",
  "mono",
];

// ============================================================================
// OKLCH <-> sRGB Math & WCAG Contrast Helpers (Zero Dependencies)
// ============================================================================

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    Number.parseInt(clean.slice(0, 2), 16) / 255,
    Number.parseInt(clean.slice(2, 4), 16) / 255,
    Number.parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`.toUpperCase();
}

export function hexToOklch(hex: string): { L: number; C: number; H: number } | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const lr = srgbToLinear(rgb[0]);
  const lg = srgbToLinear(rgb[1]);
  const lb = srgbToLinear(rgb[2]);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const b = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(a, b);
  const H = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  return { L, C, H };
}

function oklchToLinearRgb(L: number, C: number, H: number): [number, number, number] {
  const rad = (H * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function inSrgbGamut(rgb: [number, number, number]): boolean {
  return (
    rgb[0] >= -0.0005 &&
    rgb[0] <= 1.0005 &&
    rgb[1] >= -0.0005 &&
    rgb[1] <= 1.0005 &&
    rgb[2] >= -0.0005 &&
    rgb[2] <= 1.0005
  );
}

export function oklchToHex(L: number, C: number, H: number): string {
  let lo = 0;
  let hi = Math.max(0, C);
  let rgb = oklchToLinearRgb(L, hi, H);
  if (!inSrgbGamut(rgb)) {
    for (let i = 0; i < 14; i += 1) {
      const mid = (lo + hi) / 2;
      const test = oklchToLinearRgb(L, mid, H);
      if (inSrgbGamut(test)) lo = mid;
      else hi = mid;
    }
    rgb = oklchToLinearRgb(L, lo, H);
  }
  return rgbToHex(
    linearToSrgb(Math.max(0, Math.min(1, rgb[0]))),
    linearToSrgb(Math.max(0, Math.min(1, rgb[1]))),
    linearToSrgb(Math.max(0, Math.min(1, rgb[2]))),
  );
}

export function hexToRgba(hex: string, alpha: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return `rgba(130, 135, 247, ${alpha})`;
  return `rgba(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)}, ${alpha})`;
}

export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return (
    0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2])
  );
}

export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function clampColorForContrast(
  initialL: number,
  C: number,
  H: number,
  bgHex: string,
  mode: ResolvedTheme,
  minRatio = 4.75,
): string {
  let L = initialL;
  let color = oklchToHex(L, C, H);
  for (let i = 0; i < 18 && contrastRatio(color, bgHex) < minRatio; i += 1) {
    L = mode === "dark" ? Math.min(0.88, L + 0.025) : Math.max(0.3, L - 0.025);
    color = oklchToHex(L, C, H);
  }
  return color;
}

export function normalizeHue(hue: number): number {
  if (!Number.isFinite(hue)) return DEFAULT_CUSTOM_SEED.hue;
  return ((Math.round(hue) % 360) + 360) % 360;
}

export function deriveCustomPaletteColors(
  seed: CustomPaletteSeed,
  mode: ResolvedTheme,
): PaletteModeColors {
  const H = normalizeHue(seed.hue);
  const chromaTable: Record<PaletteChroma, { dark: number; light: number }> = {
    muted: { dark: 0.1, light: 0.11 },
    balanced: { dark: 0.16, light: 0.18 },
    vivid: { dark: 0.21, light: 0.23 },
  };
  const tintTable: Record<PaletteTint, number> = {
    neutral: 0,
    subtle: 0.009,
    rich: 0.017,
  };
  const C = chromaTable[seed.chroma][mode];
  const T = tintTable[seed.tint];

  const isDark = mode === "dark";
  const bgCanvas = isDark ? oklchToHex(0.165, T, H) : oklchToHex(0.992, T * 0.45, H);
  const bgRail = isDark ? oklchToHex(0.195, T * 1.1, H) : oklchToHex(0.964, T * 0.9, H);
  const bgSurface = isDark ? oklchToHex(0.225, T * 1.15, H) : "#FFFFFF";
  const bgSurfaceHover = isDark ? oklchToHex(0.258, T * 1.2, H) : oklchToHex(0.936, T * 0.9, H);
  const bgSurfaceRaised = isDark ? oklchToHex(0.295, T * 1.25, H) : oklchToHex(0.906, T * 1.05, H);
  const bgInput = isDark ? oklchToHex(0.18, T * 1.05, H) : "#FFFFFF";
  const bgCode = isDark ? bgInput : oklchToHex(0.972, T * 0.75, H);
  const bgUserTurn = isDark ? oklchToHex(0.21, T * 1.1, H) : oklchToHex(0.96, T * 0.9, H);
  const bgTaskSelected = isDark ? oklchToHex(0.255, T * 1.2, H) : "#FFFFFF";

  const theme = clampColorForContrast(isDark ? 0.72 : 0.49, C, H, bgCanvas, mode);

  let companion: string;
  if (seed.harmony === "analogous") {
    companion = clampColorForContrast(
      isDark ? 0.74 : 0.5,
      C * 0.95,
      (H + 28) % 360,
      bgCanvas,
      mode,
    );
  } else if (seed.harmony === "cool-split") {
    companion = clampColorForContrast(
      isDark ? 0.75 : 0.5,
      C * 0.9,
      (H - 58 + 360) % 360,
      bgCanvas,
      mode,
    );
  } else if (seed.harmony === "warm-gold") {
    companion = isDark ? "#D6A34D" : clampColorForContrast(0.51, 0.13, 74, bgCanvas, mode);
  } else {
    companion = isDark ? "#B0B0BE" : "#545460";
  }

  return {
    bgCanvas,
    bgRail,
    bgSurface,
    bgSurfaceHover,
    bgSurfaceRaised,
    bgInput,
    bgCode,
    bgUserTurn,
    bgTaskSelected,
    textPrimary: isDark ? "#F3F2FC" : "#151520",
    textSecondary: isDark ? "#A2A0B8" : "#58586B",
    textMuted: isDark ? "#6E6C84" : "#88889C",
    borderHairline: isDark ? "rgba(242, 240, 255, 0.065)" : "rgba(20, 20, 32, 0.065)",
    borderSubtle: isDark ? "rgba(242, 240, 255, 0.105)" : "rgba(20, 20, 32, 0.1)",
    borderStrong: isDark ? "rgba(242, 240, 255, 0.19)" : "rgba(20, 20, 32, 0.19)",
    ctaBg: isDark ? "#F3F2FC" : "#151520",
    ctaFg: isDark ? bgCanvas : "#FFFFFF",
    ctaHover: isDark ? "#FFFFFF" : "#2A2A3B",
    ctaDisabledBg: bgSurfaceHover,
    ctaDisabledFg: isDark ? "#6E6C84" : "#9E9EB0",
    theme,
    companion,
    semOk: isDark ? "#4EC49C" : "#177F5D",
    semWarn: isDark ? "#F0A73A" : "#C26D0A",
    semErr: isDark ? "#EB6B7D" : "#C9384D",
    semClosed: isDark ? "#76748C" : "#706D85",
    shimmerBase: isDark ? "#AAA8C2" : "#58586B",
    shimmerPeak: isDark ? "#F7F6FF" : "#151520",
  };
}

export function resolvePaletteModeColors(
  preference: PalettePreference,
  mode: ResolvedTheme,
): PaletteModeColors {
  if (preference.id === "custom") {
    return deriveCustomPaletteColors(preference.custom, mode);
  }
  return CURATED_PALETTE_PRESETS[preference.id][mode];
}

export function compilePaletteCssVars(
  preference: PalettePreference,
  mode: ResolvedTheme,
): Record<string, string> {
  const c = resolvePaletteModeColors(preference, mode);
  const isDark = mode === "dark";
  const isMono = preference.id === "mono";

  return {
    "--bg-canvas": c.bgCanvas,
    "--bg-rail": c.bgRail,
    "--bg-surface": c.bgSurface,
    "--bg-surface-hover": c.bgSurfaceHover,
    "--bg-surface-raised": c.bgSurfaceRaised,
    "--bg-input": c.bgInput,
    "--bg-code": c.bgCode,
    "--bg-user-turn": c.bgUserTurn,
    "--bg-task-selected": c.bgTaskSelected,

    "--border-hairline": c.borderHairline,
    "--border-subtle": c.borderSubtle,
    "--border-strong": c.borderStrong,

    "--text-primary": c.textPrimary,
    "--text-secondary": c.textSecondary,
    "--text-muted": c.textMuted,

    "--accent": c.ctaBg,
    "--accent-hover": c.ctaHover,
    "--accent-soft": isDark ? "rgba(242, 240, 255, 0.075)" : "rgba(20, 20, 32, 0.055)",
    "--accent-fg": c.ctaFg,
    "--accent-disabled-bg": c.ctaDisabledBg,
    "--accent-disabled-fg": c.ctaDisabledFg,

    "--accent-theme": c.theme,
    "--accent-theme-soft": hexToRgba(c.theme, isDark ? 0.14 : 0.09),
    "--accent-theme-border": hexToRgba(c.theme, isDark ? 0.42 : 0.34),

    "--accent-companion": c.companion,
    "--accent-companion-soft": hexToRgba(c.companion, isDark ? 0.14 : 0.09),
    "--accent-companion-border": hexToRgba(c.companion, isDark ? 0.38 : 0.32),

    /* Legacy interactive aliases mapped cleanly to primary theme */
    "--accent-interactive": c.theme,
    "--accent-interactive-soft": hexToRgba(c.theme, isDark ? 0.14 : 0.09),

    /* Scheme 1: Decisions & Steer speak in Companion Accent; live tool approvals speak in calibrated amber */
    "--brand-gold": c.companion,
    "--status-approval": c.semWarn,
    "--status-approval-bg": hexToRgba(c.semWarn, isDark ? 0.16 : 0.11),
    "--status-decision": c.companion,
    "--status-decision-bg": hexToRgba(c.companion, isDark ? 0.13 : 0.09),

    /* Active progression unified with Theme; passive health uses calibrated emerald */
    "--status-active": c.theme,
    "--status-active-bg": hexToRgba(c.theme, isDark ? 0.13 : 0.09),
    "--status-review": c.semOk,
    "--status-review-bg": hexToRgba(c.semOk, isDark ? 0.13 : 0.09),
    "--status-failed": c.semErr,
    "--status-failed-bg": hexToRgba(c.semErr, isDark ? 0.13 : 0.09),
    "--status-closed": c.semClosed,
    "--status-closed-bg": hexToRgba(c.semClosed, isDark ? 0.12 : 0.09),

    /* Live Work Spine & Active Frontier */
    "--frontier-live": c.theme,
    "--frontier-live-end": c.companion,
    "--frontier-live-soft": hexToRgba(c.theme, isDark ? 0.15 : 0.1),
    "--frontier-spine": c.borderSubtle,
    "--frontier-done-node": c.borderStrong,
    "--frontier-shimmer-base": c.shimmerBase,
    "--frontier-shimmer-peak": c.shimmerPeak,

    /* Inline reference tokens (quiet ink + subtle semantic prefix) */
    "--ref-skill-fg": c.textPrimary,
    "--ref-skill-prefix": c.companion,
    "--ref-skill-hover": hexToRgba(c.companion, isDark ? 0.13 : 0.09),

    "--ref-repo-fg": c.textPrimary,
    "--ref-repo-prefix": c.theme,
    "--ref-repo-hover": hexToRgba(c.theme, isDark ? 0.13 : 0.09),

    "--ref-task-fg": c.textPrimary,
    "--ref-task-prefix": c.theme,
    "--ref-task-hover": hexToRgba(c.theme, isDark ? 0.13 : 0.09),

    "--ref-cmd-fg": isDark ? "#D6D5E3" : "#303042",
    "--ref-cmd-bg": isDark ? "rgba(242, 240, 255, 0.06)" : "rgba(20, 20, 32, 0.05)",
    "--ref-cmd-border": isDark ? "rgba(242, 240, 255, 0.13)" : "rgba(20, 20, 32, 0.11)",

    /* Calm ink file chips at rest; primary theme elevation on hover */
    "--ref-file-fg": isDark ? "#E5E5F0" : "#222230",
    "--ref-file-fg-hover": isMono ? c.textPrimary : c.theme,
    "--ref-file-glyph": isDark ? "#8D8CA3" : "#76768C",
    "--ref-file-bg": isDark ? "rgba(242, 240, 255, 0.055)" : "rgba(20, 20, 32, 0.045)",
    "--ref-file-hover": isMono
      ? isDark
        ? "rgba(242, 240, 255, 0.12)"
        : "rgba(20, 20, 32, 0.1)"
      : hexToRgba(c.theme, isDark ? 0.14 : 0.09),
    "--ref-file-underline": isDark ? "rgba(242, 240, 255, 0.26)" : "rgba(20, 20, 32, 0.26)",

    /* Embedded terminal cursor & canvas sync */
    "--vael-term-bg": c.bgCanvas,
    "--vael-term-cursor": c.theme,
  };
}

// ============================================================================
// Validation, Serialization & Storage Helpers
// ============================================================================

export function isPalettePresetId(value: unknown): value is PalettePresetId {
  return (
    value === "velvet" ||
    value === "prism" ||
    value === "atelier" ||
    value === "jade" ||
    value === "mono"
  );
}

export function isPaletteId(value: unknown): value is PaletteId {
  return isPalettePresetId(value) || value === "custom";
}

function isHarmony(value: unknown): value is PaletteHarmony {
  return (
    value === "analogous" ||
    value === "cool-split" ||
    value === "warm-gold" ||
    value === "monochrome"
  );
}

function isChroma(value: unknown): value is PaletteChroma {
  return value === "muted" || value === "balanced" || value === "vivid";
}

function isTint(value: unknown): value is PaletteTint {
  return value === "neutral" || value === "subtle" || value === "rich";
}

export function sanitizePalettePreference(raw: unknown): PalettePreference {
  if (!raw || typeof raw !== "object") {
    return { id: DEFAULT_PALETTE_PREFERENCE.id, custom: { ...DEFAULT_CUSTOM_SEED } };
  }
  const obj = raw as Record<string, unknown>;
  const id: PaletteId = isPaletteId(obj.id) ? obj.id : DEFAULT_PALETTE_PREFERENCE.id;
  const customRaw =
    obj.custom && typeof obj.custom === "object" ? (obj.custom as Record<string, unknown>) : {};
  const custom: CustomPaletteSeed = {
    hue: typeof customRaw.hue === "number" ? normalizeHue(customRaw.hue) : DEFAULT_CUSTOM_SEED.hue,
    harmony: isHarmony(customRaw.harmony) ? customRaw.harmony : DEFAULT_CUSTOM_SEED.harmony,
    chroma: isChroma(customRaw.chroma) ? customRaw.chroma : DEFAULT_CUSTOM_SEED.chroma,
    tint: isTint(customRaw.tint) ? customRaw.tint : DEFAULT_CUSTOM_SEED.tint,
  };
  return { id, custom };
}

export function loadPalettePreference(
  storage?: Pick<Storage, "getItem"> | null,
): PalettePreference {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(PALETTE_STORAGE_KEY);
    if (!raw) {
      return { id: DEFAULT_PALETTE_PREFERENCE.id, custom: { ...DEFAULT_CUSTOM_SEED } };
    }
    return sanitizePalettePreference(JSON.parse(raw));
  } catch {
    return { id: DEFAULT_PALETTE_PREFERENCE.id, custom: { ...DEFAULT_CUSTOM_SEED } };
  }
}

export function savePalettePreference(
  preference: PalettePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return;
    store.setItem(PALETTE_STORAGE_KEY, JSON.stringify(preference));
    const bootCache = {
      id: preference.id,
      dark: compilePaletteCssVars(preference, "dark"),
      light: compilePaletteCssVars(preference, "light"),
    };
    store.setItem(PALETTE_BOOT_CACHE_KEY, JSON.stringify(bootCache));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function applyPaletteToDocument(
  preference: PalettePreference,
  resolvedTheme: ResolvedTheme,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-palette", preference.id);
  const vars = compilePaletteCssVars(preference, resolvedTheme);
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  const bgCanvas = vars["--bg-canvas"];
  syncThemeColorMeta(resolvedTheme, bgCanvas);
}

export function subscribePaletteStorage(
  onChange: (preference: PalettePreference) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== PALETTE_STORAGE_KEY) return;
    if (!event.newValue) {
      onChange({ id: DEFAULT_PALETTE_PREFERENCE.id, custom: { ...DEFAULT_CUSTOM_SEED } });
      return;
    }
    try {
      onChange(sanitizePalettePreference(JSON.parse(event.newValue)));
    } catch {
      onChange({ id: DEFAULT_PALETTE_PREFERENCE.id, custom: { ...DEFAULT_CUSTOM_SEED } });
    }
  };
  window.addEventListener("storage", handleStorage);
  return () => window.removeEventListener("storage", handleStorage);
}

export interface ShareablePaletteRecipe {
  v: 1;
  accent: string;
  harmony: PaletteHarmony;
  chroma: PaletteChroma;
  tint: PaletteTint;
}

export function serializeCustomPaletteRecipe(seed: CustomPaletteSeed): string {
  const darkColors = deriveCustomPaletteColors(seed, "dark");
  const recipe: ShareablePaletteRecipe = {
    v: 1,
    accent: darkColors.theme,
    harmony: seed.harmony,
    chroma: seed.chroma,
    tint: seed.tint,
  };
  return JSON.stringify(recipe);
}

export function parseCustomPaletteRecipe(
  raw: string,
  t?: Translator<VaelMessageCatalog>["t"],
): { ok: true; seed: CustomPaletteSeed; clamped: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: t
        ? t("settings.appearance.palette.importError.empty")
        : "Paste a JSON recipe or hex color.",
    };
  }

  // Convenience: allow pasting a bare #RRGGBB hex string directly
  const directOklch = hexToOklch(trimmed);
  if (directOklch) {
    return {
      ok: true,
      seed: { ...DEFAULT_CUSTOM_SEED, hue: normalizeHue(directOklch.H) },
      clamped: directOklch.L > 0.82 || directOklch.L < 0.35,
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return {
        ok: false,
        error: t
          ? t("settings.appearance.palette.importError.notObject")
          : "Expected a JSON object with an accent hex color.",
      };
    }
    let hue = DEFAULT_CUSTOM_SEED.hue;
    let clamped = false;
    if (typeof parsed.accent === "string") {
      const oklch = hexToOklch(parsed.accent);
      if (!oklch) {
        return {
          ok: false,
          error: t
            ? t("settings.appearance.palette.importError.invalidHex")
            : "Invalid accent hex color (expected #RRGGBB).",
        };
      }
      hue = normalizeHue(oklch.H);
      clamped = oklch.L > 0.82 || oklch.L < 0.35;
    } else if (typeof parsed.hue === "number" && Number.isFinite(parsed.hue)) {
      hue = normalizeHue(parsed.hue);
    } else {
      return {
        ok: false,
        error: t
          ? t("settings.appearance.palette.importError.missingAccent")
          : 'Missing "accent" hex (e.g. "#8287F7").',
      };
    }

    return {
      ok: true,
      seed: {
        hue,
        harmony: isHarmony(parsed.harmony) ? parsed.harmony : DEFAULT_CUSTOM_SEED.harmony,
        chroma: isChroma(parsed.chroma) ? parsed.chroma : DEFAULT_CUSTOM_SEED.chroma,
        tint: isTint(parsed.tint) ? parsed.tint : DEFAULT_CUSTOM_SEED.tint,
      },
      clamped,
    };
  } catch {
    return { ok: false, error: "Invalid JSON syntax." };
  }
}
