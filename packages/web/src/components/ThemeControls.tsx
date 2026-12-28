import { Menu } from "@base-ui/react/menu";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { useT } from "@vael/i18n/react";
import { Check, Copy, Download, Monitor, Moon, RotateCcw, Sun } from "lucide-react";
import { useId, useState } from "react";
import {
  CURATED_PALETTE_PRESETS,
  contrastRatio,
  DEFAULT_CUSTOM_SEED,
  deriveCustomPaletteColors,
  hexToOklch,
  isPaletteId,
  normalizeHue,
  PALETTE_PRESET_ORDER,
  type PaletteChroma,
  type PaletteHarmony,
  type PalettePreference,
  type PaletteTint,
  parseCustomPaletteRecipe,
  QUICK_HUE_ANCHORS,
  resolvePaletteModeColors,
  serializeCustomPaletteRecipe,
} from "../lib/palette.js";
import { isThemePreference, type ResolvedTheme, type ThemePreference } from "../lib/theme.js";
import styles from "../styles/theme-controls.module.css";

function renderThemeIcon(preference: ThemePreference, size: number) {
  if (preference === "system") return <Monitor size={size} />;
  if (preference === "dark") return <Moon size={size} />;
  return <Sun size={size} />;
}

export function themePreferenceLabel(preference: ThemePreference): string {
  if (preference === "system") return "System";
  if (preference === "dark") return "Dark";
  return "Light";
}

declare const __VAEL_BRAND_MARK_URL__: string | null | undefined;

/**
 * Dynamic inline Astral Veil brand mark synchronized with `--accent-theme` and `--accent-companion`.
 * When a rebranded build provides custom icons via `brand.json` (`iconsDir`), renders that brand mark instead.
 */
export function VaelBrandMark({ size = 20, className }: { size?: number; className?: string }) {
  const uid = useId();
  const customMarkUrl =
    typeof __VAEL_BRAND_MARK_URL__ === "string" && __VAEL_BRAND_MARK_URL__.length > 0
      ? __VAEL_BRAND_MARK_URL__
      : null;

  if (customMarkUrl) {
    return (
      <img
        src={customMarkUrl}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        className={className}
        style={
          className
            ? undefined
            : { display: "block", borderRadius: Math.max(4, Math.round(size * 0.25)) }
        }
      />
    );
  }

  const bgId = `${uid}-bg`;
  const glowId = `${uid}-glow`;
  const wlId = `${uid}-wl`;
  const wrId = `${uid}-wr`;
  const riftId = `${uid}-rift`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="0" x2="28" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#191B30" />
          <stop offset="100%" stopColor="#0B0C17" />
        </linearGradient>
        <radialGradient id={glowId} cx="50%" cy="50%" r="48%">
          <stop offset="0%" stopColor="var(--accent-companion)" stopOpacity="0.78" />
          <stop offset="52%" stopColor="var(--accent-theme)" stopOpacity="0.36" />
          <stop offset="100%" stopColor="var(--accent-theme)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={wlId} x1="5" y1="7" x2="15" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ECECFA" />
          <stop offset="100%" stopColor="#9CA0C6" />
        </linearGradient>
        <linearGradient id={wrId} x1="27" y1="25" x2="17" y2="7" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#D2D3F0" />
          <stop offset="100%" stopColor="#7B7FA8" />
        </linearGradient>
        <linearGradient id={riftId} x1="20" y1="7" x2="12" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--accent-theme)" />
          <stop offset="50%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="var(--accent-companion)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill={`url(#${bgId})`} />
      <circle cx="16" cy="16" r="13.5" fill={`url(#${glowId})`} />
      <path
        d="M5.6 10.6 C5.1 11.4 5.1 12.4 5.5 13.6 L8.4 23.0 C8.9 24.6 10.9 24.9 11.6 23.4 C12.9 19.2 14.9 13.6 16.5 7.9 C16.9 6.5 15.5 5.4 14.2 6.0 L6.7 9.7 C6.2 9.9 5.9 10.2 5.6 10.6 Z"
        fill={`url(#${wlId})`}
      />
      <path
        d="M26.4 21.4 C26.9 20.6 26.9 19.6 26.5 18.4 L23.6 9.0 C23.1 7.4 21.1 7.1 20.4 8.6 C19.1 12.8 17.1 18.4 15.5 24.1 C15.1 25.5 16.5 26.6 17.8 26.0 L25.3 22.3 C25.8 22.1 26.1 21.8 26.4 21.4 Z"
        fill={`url(#${wrId})`}
      />
      <path
        d="M19.8 8.2 L12.2 23.8"
        stroke={`url(#${riftId})`}
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="2.2" fill="#FFFFFF" />
    </svg>
  );
}

function MiniaturePlate({
  kind,
  palettePreference,
}: {
  kind: ThemePreference;
  palettePreference: PalettePreference;
}) {
  const dark = resolvePaletteModeColors(palettePreference, "dark");
  const light = resolvePaletteModeColors(palettePreference, "light");

  const renderHalf = (mode: "dark" | "light", compact: boolean) => {
    const colors = mode === "dark" ? dark : light;
    const inkPrimary = mode === "dark" ? "rgba(243, 242, 252, 0.82)" : "rgba(21, 20, 34, 0.76)";
    const inkMuted = mode === "dark" ? "rgba(243, 242, 252, 0.22)" : "rgba(21, 20, 34, 0.18)";
    const borderEdge = mode === "dark" ? "rgba(243, 242, 252, 0.08)" : "rgba(21, 20, 34, 0.08)";

    return (
      <div className={styles.plateHalf} style={{ background: colors.bgCanvas }}>
        <div
          className={compact ? `${styles.miniRail} ${styles.miniRailCompact}` : styles.miniRail}
          style={{ background: colors.bgRail, borderRight: `1px solid ${borderEdge}` }}
        >
          <span className={styles.miniLine} style={{ width: "52%", background: colors.theme }} />
          <span className={styles.miniLine} style={{ width: "76%", background: inkMuted }} />
          <span className={styles.miniLine} style={{ width: "60%", background: inkMuted }} />
        </div>
        <div className={styles.miniStage}>
          <div
            className={styles.miniCard}
            style={{ background: colors.bgSurface, border: `1px solid ${borderEdge}` }}
          >
            <span
              className={styles.miniLine}
              style={{ width: "58%", height: 4, background: inkPrimary }}
            />
            <span
              className={styles.miniLine}
              style={{ width: "80%", background: colors.companion, opacity: 0.78 }}
            />
          </div>
        </div>
      </div>
    );
  };

  if (kind === "system") {
    return (
      <div className={styles.plate} aria-hidden="true">
        {renderHalf("dark", true)}
        <div className={styles.plateSplitDivider} />
        {renderHalf("light", true)}
      </div>
    );
  }

  return (
    <div className={styles.plate} aria-hidden="true">
      {renderHalf(kind, false)}
    </div>
  );
}

/**
 * Three-column Material Specimen Selector for Settings -> General -> Interface -> Appearance.
 */
export function ThemeSpecimenPicker({
  preference,
  systemTheme,
  palettePreference,
  onChange,
}: {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  palettePreference: PalettePreference;
  onChange: (next: ThemePreference) => void;
}) {
  const { t } = useT();
  const options: Array<{ value: ThemePreference; title: string; subtitle: string }> = [
    {
      value: "system",
      title: t("settings.appearance.theme.system"),
      subtitle:
        systemTheme === "dark"
          ? t("settings.appearance.theme.currentlyDark")
          : t("settings.appearance.theme.currentlyLight"),
    },
    {
      value: "dark",
      title: t("settings.appearance.theme.dark"),
      subtitle: t("settings.appearance.theme.darkSubtitle"),
    },
    {
      value: "light",
      title: t("settings.appearance.theme.light"),
      subtitle: t("settings.appearance.theme.lightSubtitle"),
    },
  ];

  return (
    <RadioGroup
      aria-label={t("settings.appearance.title")}
      className={styles.specimenGrid}
      value={preference}
      onValueChange={(value) => {
        if (isThemePreference(value)) {
          onChange(value);
        }
      }}
    >
      {options.map((opt) => {
        const selected = preference === opt.value;
        return (
          <Radio.Root key={opt.value} value={opt.value} className={styles.specimenCard}>
            <MiniaturePlate kind={opt.value} palettePreference={palettePreference} />
            <div className={styles.specimenMeta}>
              <div className={styles.specimenTitleRow}>
                <span className={styles.specimenTitle}>
                  {renderThemeIcon(opt.value, 13)}
                  <span>{opt.title}</span>
                </span>
                {selected && <span className={styles.activeDot} aria-hidden="true" />}
              </div>
              <span className={styles.specimenSub}>{opt.subtitle}</span>
            </div>
          </Radio.Root>
        );
      })}
    </RadioGroup>
  );
}

export function PalettePicker({
  preference,
  resolvedTheme,
  onChange,
}: {
  preference: PalettePreference;
  resolvedTheme: ResolvedTheme;
  onChange: (next: PalettePreference) => void;
}) {
  const { t } = useT();
  const chromaOptions: ReadonlyArray<{ value: PaletteChroma; label: string }> = [
    { value: "muted", label: t("settings.appearance.palette.chroma.muted") },
    { value: "balanced", label: t("settings.appearance.palette.chroma.balanced") },
    { value: "vivid", label: t("settings.appearance.palette.chroma.vivid") },
  ];
  const harmonyOptions: ReadonlyArray<{ value: PaletteHarmony; label: string }> = [
    { value: "analogous", label: t("settings.appearance.palette.harmony.analogous") },
    { value: "cool-split", label: t("settings.appearance.palette.harmony.coolSplit") },
    { value: "warm-gold", label: t("settings.appearance.palette.harmony.warmGold") },
    { value: "monochrome", label: t("settings.appearance.palette.harmony.monochrome") },
  ];
  const tintOptions: ReadonlyArray<{ value: PaletteTint; label: string }> = [
    { value: "neutral", label: t("settings.appearance.palette.tint.neutral") },
    { value: "subtle", label: t("settings.appearance.palette.tint.subtle") },
    { value: "rich", label: t("settings.appearance.palette.tint.rich") },
  ];
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [inputClamped, setInputClamped] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importValue, setImportValue] = useState("");
  const [importError, setImportError] = useState<string | null>(null);

  const isCustom = preference.id === "custom";
  const customDark = deriveCustomPaletteColors(preference.custom, "dark");
  const customLight = deriveCustomPaletteColors(preference.custom, "light");
  const customActive = resolvedTheme === "dark" ? customDark : customLight;

  const activeDark = resolvePaletteModeColors(preference, "dark");
  const activeLight = resolvePaletteModeColors(preference, "light");
  const darkRatio = contrastRatio(activeDark.theme, activeDark.bgCanvas);
  const lightRatio = contrastRatio(activeLight.theme, activeLight.bgCanvas);

  function selectPreset(id: PalettePreference["id"]) {
    setHexDraft(null);
    setInputClamped(false);
    setImportError(null);
    if (id === "custom" && preference.id !== "custom") {
      const seed = CURATED_PALETTE_PRESETS[preference.id].seed;
      onChange({ id: "custom", custom: { ...seed } });
      return;
    }
    onChange({ ...preference, id });
  }

  function updateCustom(patch: Partial<PalettePreference["custom"]>, clamped = false) {
    setInputClamped(clamped);
    onChange({
      id: "custom",
      custom: { ...preference.custom, ...patch },
    });
  }

  async function handleCopyJson() {
    const recipe = serializeCustomPaletteRecipe(preference.custom);
    try {
      await navigator.clipboard.writeText(recipe);
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // Clipboard unavailable in insecure context
    }
  }

  function handleApplyImport() {
    const result = parseCustomPaletteRecipe(importValue);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    setImportError(null);
    setImportOpen(false);
    setImportValue("");
    setHexDraft(null);
    setInputClamped(result.clamped);
    onChange({ id: "custom", custom: result.seed });
  }

  return (
    <div className={styles.paletteWrap}>
      <RadioGroup
        aria-label={t("settings.appearance.palette.sectionTitle")}
        className={styles.paletteGrid}
        value={preference.id}
        onValueChange={(value) => {
          if (isPaletteId(value)) {
            selectPreset(value);
          }
        }}
      >
        {PALETTE_PRESET_ORDER.map((id) => {
          const preset = CURATED_PALETTE_PRESETS[id];
          const colors = preset[resolvedTheme];
          const active = preference.id === id;
          return (
            <Radio.Root key={id} value={id} className={styles.paletteTile} data-active={active}>
              <span className={styles.paletteTileLeft}>
                <span
                  className={styles.prismOrb}
                  style={{
                    background: `linear-gradient(135deg, ${colors.theme} 0 54%, ${colors.companion} 54% 100%)`,
                  }}
                />
                <span className={styles.paletteTileCopy}>
                  <span className={styles.paletteName}>{preset.name}</span>
                  <span className={styles.paletteSub}>{preset.subtitle}</span>
                </span>
              </span>
            </Radio.Root>
          );
        })}

        <Radio.Root value="custom" className={styles.paletteTile} data-active={isCustom}>
          <span className={styles.paletteTileLeft}>
            <span
              className={styles.prismOrb}
              style={{
                background: `linear-gradient(135deg, ${customActive.theme} 0 54%, ${customActive.companion} 54% 100%)`,
              }}
            />
            <span className={styles.paletteTileCopy}>
              <span className={styles.paletteName}>{t("settings.appearance.palette.custom")}</span>
              <span className={styles.paletteSub}>
                OKLCH · {Math.round(preference.custom.hue)}°
              </span>
            </span>
          </span>
        </Radio.Root>
      </RadioGroup>

      {isCustom && (
        <div className={styles.bench}>
          <div className={styles.benchGroup}>
            <div className={styles.benchLabelRow}>
              <span className={styles.benchLabel}>
                {t("settings.appearance.palette.primaryHue")}
                <span className={styles.hueDegree}>{Math.round(preference.custom.hue)}°</span>
              </span>
              <label className={styles.hexInputWrap}>
                <span className={styles.hexChip} style={{ background: customActive.theme }} />
                <input
                  type="text"
                  className={styles.hexInput}
                  value={hexDraft ?? customActive.theme}
                  maxLength={7}
                  spellCheck={false}
                  aria-label="Primary accent hex"
                  onChange={(e) => {
                    const next = e.target.value;
                    setHexDraft(next);
                    const parsed = hexToOklch(next);
                    if (parsed) {
                      updateCustom(
                        { hue: normalizeHue(parsed.H) },
                        parsed.L > 0.82 || parsed.L < 0.35,
                      );
                    }
                  }}
                  onBlur={() => setHexDraft(null)}
                />
              </label>
            </div>

            <div className={styles.hueSliderWrap}>
              <div className={styles.hueTrack} />
              <input
                type="range"
                className={styles.hueRange}
                min={0}
                max={359}
                value={Math.round(preference.custom.hue)}
                aria-label="Primary accent hue"
                onChange={(e) => {
                  setHexDraft(null);
                  updateCustom({ hue: Number(e.target.value) }, false);
                }}
              />
            </div>

            <div className={styles.anchorRow}>
              <fieldset className={styles.anchorDots} aria-label="Quick hue anchors">
                {QUICK_HUE_ANCHORS.map((anchor) => (
                  <button
                    key={anchor.name}
                    type="button"
                    className={styles.anchorDot}
                    title={anchor.name}
                    aria-label={anchor.name}
                    data-active={Math.abs(preference.custom.hue - anchor.hue) < 8}
                    style={{ background: anchor.hex }}
                    onClick={() => {
                      setHexDraft(null);
                      updateCustom({ hue: anchor.hue }, false);
                    }}
                  />
                ))}
              </fieldset>

              <div className={styles.benchSegmented} style={{ width: 196 }}>
                {chromaOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={styles.benchSegBtn}
                    data-active={preference.custom.chroma === opt.value}
                    onClick={() => updateCustom({ chroma: opt.value }, false)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={styles.benchTwoCol}>
            <div className={styles.benchGroup}>
              <span className={styles.benchLabel}>
                {t("settings.appearance.palette.companionHarmony")}
              </span>
              <div className={styles.benchSegmented}>
                {harmonyOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={styles.benchSegBtn}
                    data-active={preference.custom.harmony === opt.value}
                    onClick={() => updateCustom({ harmony: opt.value }, false)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.benchGroup}>
              <span className={styles.benchLabel}>
                {t("settings.appearance.palette.surfaceTint")}
              </span>
              <div className={styles.benchSegmented}>
                {tintOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={styles.benchSegBtn}
                    data-active={preference.custom.tint === opt.value}
                    onClick={() => updateCustom({ tint: opt.value }, false)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {importOpen && (
            <div className={styles.benchGroup}>
              <div className={styles.importRow}>
                <input
                  type="text"
                  className={styles.importInput}
                  value={importValue}
                  onChange={(e) => {
                    setImportValue(e.target.value);
                    setImportError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleApplyImport();
                  }}
                  placeholder='{"v":1,"accent":"#8287F7","harmony":"analogous","chroma":"balanced","tint":"subtle"}'
                  aria-label="Theme JSON recipe"
                />
                <button type="button" className={styles.benchActionBtn} onClick={handleApplyImport}>
                  {t("common.actions.apply")}
                </button>
              </div>
              {importError && <span className={styles.importError}>{importError}</span>}
            </div>
          )}

          <div className={styles.benchFooter}>
            <div className={styles.contrastBadges}>
              <span className={styles.contrastPill}>
                {t("settings.appearance.theme.dark")}{" "}
                <span className={styles.contrastOk}>{darkRatio.toFixed(1)}:1 AA</span>
              </span>
              <span className={styles.contrastPill}>
                {t("settings.appearance.theme.light")}{" "}
                <span className={styles.contrastOk}>{lightRatio.toFixed(1)}:1 AA</span>
              </span>
              {inputClamped && (
                <span className={styles.clampedHint}>
                  {t("settings.appearance.palette.autoCalibrated")}
                </span>
              )}
            </div>

            <div className={styles.benchActions}>
              <button
                type="button"
                className={styles.benchActionBtn}
                onClick={() => void handleCopyJson()}
              >
                {copiedJson ? <Check size={12} /> : <Copy size={12} />}
                {copiedJson
                  ? t("common.actions.copied")
                  : t("settings.appearance.palette.copyJson")}
              </button>
              <button
                type="button"
                className={styles.benchActionBtn}
                onClick={() => {
                  setImportOpen((open) => !open);
                  setImportError(null);
                }}
              >
                <Download size={12} />
                {t("common.actions.import")}
              </button>
              <button
                type="button"
                className={styles.benchActionBtn}
                onClick={() => {
                  setHexDraft(null);
                  setInputClamped(false);
                  onChange({ id: "velvet", custom: { ...DEFAULT_CUSTOM_SEED } });
                }}
              >
                <RotateCcw size={12} />
                {t("common.actions.reset")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Compact trigger that opens a minimal appearance menu (System / Dark / Light + quick palette orbs).
 */
export function ThemeMenuTrigger({
  preference,
  systemTheme,
  onChange,
  palettePreference,
  resolvedTheme,
  onPaletteChange,
  triggerClassName,
  side = "top",
  align = "end",
  showLabel = false,
  iconSize = 14,
}: {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  onChange: (next: ThemePreference) => void;
  palettePreference?: PalettePreference;
  resolvedTheme?: ResolvedTheme;
  onPaletteChange?: (next: PalettePreference) => void;
  triggerClassName?: string;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  showLabel?: boolean;
  iconSize?: number;
}) {
  const { t } = useT();
  const localizedThemeLabel = (pref: ThemePreference): string =>
    pref === "system"
      ? t("settings.appearance.theme.system")
      : pref === "dark"
        ? t("settings.appearance.theme.dark")
        : t("settings.appearance.theme.light");

  const label = localizedThemeLabel(preference);
  const resolvedSystemLabel =
    systemTheme === "dark"
      ? t("settings.appearance.theme.dark")
      : t("settings.appearance.theme.light");
  const title =
    preference === "system"
      ? t("settings.appearance.theme.menuTitleSystem", { resolved: resolvedSystemLabel })
      : t("settings.appearance.theme.menuTitle", { label });
  const effectiveTheme = resolvedTheme ?? (preference === "system" ? systemTheme : preference);

  return (
    <Menu.Root>
      <Menu.Trigger
        className={triggerClassName}
        title={title}
        aria-label={title}
        data-theme-preference={preference}
      >
        {renderThemeIcon(preference, iconSize)}
        {showLabel && <span>{label}</span>}
      </Menu.Trigger>

      <Menu.Portal>
        <Menu.Positioner side={side} align={align} sideOffset={6}>
          <Menu.Popup className={styles.menuPopup}>
            <Menu.RadioGroup
              value={preference}
              onValueChange={(value) => {
                if (isThemePreference(value)) {
                  onChange(value);
                }
              }}
            >
              {(["system", "dark", "light"] as const).map((opt) => (
                <Menu.RadioItem key={opt} value={opt} className={styles.menuItem}>
                  <span className={styles.menuItemLeft}>
                    {renderThemeIcon(opt, 13)}
                    <span>{localizedThemeLabel(opt)}</span>
                  </span>
                  <span className={styles.menuItemRight}>
                    {opt === "system" && (
                      <span className={styles.menuItemMeta}>{resolvedSystemLabel}</span>
                    )}
                    <Menu.RadioItemIndicator className={styles.activeDot} />
                  </span>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>

            {palettePreference && onPaletteChange && (
              <>
                <div className={styles.menuDivider} />
                <fieldset
                  className={styles.quickSwatchRow}
                  aria-label={t("settings.appearance.palette.quickAria")}
                >
                  {PALETTE_PRESET_ORDER.map((id) => {
                    const preset = CURATED_PALETTE_PRESETS[id];
                    const colors = preset[effectiveTheme];
                    const active = palettePreference.id === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        className={styles.quickSwatchBtn}
                        data-active={active}
                        title={preset.fullName}
                        aria-label={preset.fullName}
                        onClick={() => onPaletteChange({ ...palettePreference, id })}
                      >
                        <span
                          className={styles.quickSwatchOrb}
                          style={{
                            background: `linear-gradient(135deg, ${colors.theme} 0 54%, ${colors.companion} 54% 100%)`,
                          }}
                        />
                      </button>
                    );
                  })}
                  {(() => {
                    const customColors = deriveCustomPaletteColors(
                      palettePreference.custom,
                      effectiveTheme,
                    );
                    const active = palettePreference.id === "custom";
                    return (
                      <button
                        type="button"
                        className={styles.quickSwatchBtn}
                        data-active={active}
                        title={t("settings.appearance.palette.customTitle", {
                          hue: Math.round(palettePreference.custom.hue),
                        })}
                        aria-label={t("settings.appearance.palette.custom")}
                        onClick={() => onPaletteChange({ ...palettePreference, id: "custom" })}
                      >
                        <span
                          className={styles.quickSwatchOrb}
                          style={{
                            background: `linear-gradient(135deg, ${customColors.theme} 0 54%, ${customColors.companion} 54% 100%)`,
                          }}
                        />
                      </button>
                    );
                  })()}
                </fieldset>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
