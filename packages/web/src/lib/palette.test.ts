import { describe, expect, it } from "vitest";
import {
  CURATED_PALETTE_PRESETS,
  compilePaletteCssVars,
  contrastRatio,
  DEFAULT_CUSTOM_SEED,
  deriveCustomPaletteColors,
  loadPalettePreference,
  PALETTE_BOOT_CACHE_KEY,
  PALETTE_PRESET_ORDER,
  PALETTE_STORAGE_KEY,
  type PaletteChroma,
  type PaletteHarmony,
  type PaletteTint,
  parseCustomPaletteRecipe,
  savePalettePreference,
  serializeCustomPaletteRecipe,
} from "./palette.js";

describe("parametric OKLCH palette engine", () => {
  it("guarantees WCAG AA contrast (>= 4.5:1) for every curated preset in Dark and Light", () => {
    for (const id of PALETTE_PRESET_ORDER) {
      const preset = CURATED_PALETTE_PRESETS[id];
      const darkRatio = contrastRatio(preset.dark.theme, preset.dark.bgCanvas);
      const lightRatio = contrastRatio(preset.light.theme, preset.light.bgCanvas);
      const darkCompRatio = contrastRatio(preset.dark.companion, preset.dark.bgCanvas);
      const lightCompRatio = contrastRatio(preset.light.companion, preset.light.bgCanvas);
      expect(darkRatio, `${id} dark contrast`).toBeGreaterThanOrEqual(4.5);
      expect(lightRatio, `${id} light contrast`).toBeGreaterThanOrEqual(4.5);
      expect(darkCompRatio, `${id} dark companion contrast`).toBeGreaterThanOrEqual(4.5);
      expect(lightCompRatio, `${id} light companion contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("maintains clear light-mode hover and raised surface separation across presets and custom OKLCH", () => {
    for (const id of PALETTE_PRESET_ORDER) {
      const light = CURATED_PALETTE_PRESETS[id].light;
      expect(
        contrastRatio(light.bgSurfaceHover, light.bgSurface),
        `${id} light hover step`,
      ).toBeGreaterThanOrEqual(1.18);
      expect(
        contrastRatio(light.bgSurfaceRaised, light.bgSurfaceHover),
        `${id} light raised step`,
      ).toBeGreaterThanOrEqual(1.08);
    }
    const customLight = deriveCustomPaletteColors(DEFAULT_CUSTOM_SEED, "light");
    expect(contrastRatio(customLight.bgSurfaceHover, customLight.bgSurface)).toBeGreaterThanOrEqual(
      1.18,
    );
    expect(
      contrastRatio(customLight.bgSurfaceRaised, customLight.bgSurfaceHover),
    ).toBeGreaterThanOrEqual(1.08);
  });

  it("guarantees WCAG AA contrast across all 360° hues, chromas, harmonies, and tints", () => {
    const chromas: PaletteChroma[] = ["muted", "balanced", "vivid"];
    const harmonies: PaletteHarmony[] = ["analogous", "cool-split", "warm-gold", "monochrome"];
    const tints: PaletteTint[] = ["neutral", "subtle", "rich"];

    for (const chroma of chromas) {
      for (const tint of tints) {
        for (let hue = 0; hue < 360; hue += 10) {
          const dark = deriveCustomPaletteColors(
            { hue, chroma, harmony: "analogous", tint },
            "dark",
          );
          const light = deriveCustomPaletteColors(
            { hue, chroma, harmony: "analogous", tint },
            "light",
          );
          expect(contrastRatio(dark.theme, dark.bgCanvas)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(light.theme, light.bgCanvas)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    for (const harmony of harmonies) {
      const dark = deriveCustomPaletteColors({ ...DEFAULT_CUSTOM_SEED, harmony }, "dark");
      const light = deriveCustomPaletteColors({ ...DEFAULT_CUSTOM_SEED, harmony }, "light");
      expect(contrastRatio(dark.companion, dark.bgCanvas)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light.companion, light.bgCanvas)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("maps decisions and live frontier cleanly per Scheme 1 (no muddy brass in Velvet)", () => {
    const velvetLight = compilePaletteCssVars(
      { id: "velvet", custom: DEFAULT_CUSTOM_SEED },
      "light",
    );
    expect(velvetLight["--accent-theme"]).toBe("#4F46E5");
    expect(velvetLight["--accent-companion"]).toBe("#784BF2");
    expect(velvetLight["--status-approval"]).toBe("#C26D0A");
    expect(velvetLight["--status-decision"]).toBe("#784BF2");
    expect(velvetLight["--frontier-live"]).toBe("#4F46E5");
    expect(velvetLight["--frontier-live-end"]).toBe("#784BF2");
    expect(velvetLight["--vael-term-cursor"]).toBe("#4F46E5");
  });

  it("round-trips shareable JSON recipes and validates bad inputs gracefully", () => {
    const seed = {
      hue: 204,
      harmony: "cool-split" as const,
      chroma: "vivid" as const,
      tint: "rich" as const,
    };
    const json = serializeCustomPaletteRecipe(seed);
    const parsed = parseCustomPaletteRecipe(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(Math.abs(parsed.seed.hue - seed.hue)).toBeLessThanOrEqual(2);
      expect(parsed.seed.harmony).toBe("cool-split");
      expect(parsed.seed.chroma).toBe("vivid");
      expect(parsed.seed.tint).toBe("rich");
    }

    // Bare hex shortcut + contrast clamping indicator on bright yellow
    const yellow = parseCustomPaletteRecipe("#F4E04D");
    expect(yellow.ok).toBe(true);
    if (yellow.ok) {
      expect(yellow.clamped).toBe(true);
    }

    expect(parseCustomPaletteRecipe("not json").ok).toBe(false);
    expect(parseCustomPaletteRecipe("{}").ok).toBe(false);
  });

  it("persists preference and zero-FOUC boot cache cleanly", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    expect(loadPalettePreference(storage).id).toBe("velvet");

    savePalettePreference(
      {
        id: "custom",
        custom: { hue: 304, harmony: "analogous", chroma: "vivid", tint: "subtle" },
      },
      storage,
    );

    const loaded = loadPalettePreference(storage);
    expect(loaded.id).toBe("custom");
    expect(loaded.custom.hue).toBe(304);
    expect(map.has(PALETTE_STORAGE_KEY)).toBe(true);
    expect(map.has(PALETTE_BOOT_CACHE_KEY)).toBe(true);

    const cache = JSON.parse(map.get(PALETTE_BOOT_CACHE_KEY) ?? "{}") as {
      id?: string;
      dark?: Record<string, string>;
      light?: Record<string, string>;
    };
    expect(cache.id).toBe("custom");
    expect(cache.dark?.["--bg-canvas"]).toBeTruthy();
    expect(cache.light?.["--accent-theme"]).toBeTruthy();
  });
});
