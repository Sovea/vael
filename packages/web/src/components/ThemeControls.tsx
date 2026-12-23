import { Menu } from "@base-ui/react/menu";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Monitor, Moon, Sun } from "lucide-react";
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

function MiniaturePlate({ kind }: { kind: ThemePreference }) {
  if (kind === "system") {
    return (
      <div className={`${styles.plate} ${styles.plateSplit}`} aria-hidden="true">
        <div className={`${styles.plateHalf} ${styles.plateHalfDark}`}>
          <div className={`${styles.miniRailDark} ${styles.miniRailCompact}`}>
            <span className={styles.miniBrassDark} />
            <span className={styles.miniRailLineDark} />
            <span className={styles.miniRailLineDark} />
          </div>
          <div className={styles.miniStage}>
            <div className={styles.miniCardDark}>
              <span className={styles.miniBarDarkPrimary} />
              <span className={styles.miniBarDarkMuted} />
            </div>
          </div>
        </div>
        <div className={`${styles.plateHalf} ${styles.plateHalfLight}`}>
          <div className={styles.miniStage}>
            <div className={styles.miniCardLight}>
              <span className={styles.miniBarLightPrimary} />
              <span className={styles.miniBarLightMuted} />
            </div>
            <span className={styles.miniBrassLight} />
          </div>
        </div>
      </div>
    );
  }

  if (kind === "dark") {
    return (
      <div className={`${styles.plate} ${styles.plateDark}`} aria-hidden="true">
        <div className={styles.miniRailDark}>
          <span className={styles.miniBrassDark} />
          <span className={styles.miniRailLineDark} />
          <span className={styles.miniRailLineDark} />
        </div>
        <div className={styles.miniStage}>
          <div className={styles.miniCardDark}>
            <span className={styles.miniBarDarkPrimary} />
            <span className={styles.miniBarDarkMuted} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`${styles.plate} ${styles.plateLight}`} aria-hidden="true">
      <div className={styles.miniRailLight}>
        <span className={styles.miniBrassLight} />
        <span className={styles.miniRailLineLight} />
        <span className={styles.miniRailLineLight} />
      </div>
      <div className={styles.miniStage}>
        <div className={styles.miniCardLight}>
          <span className={styles.miniBarLightPrimary} />
          <span className={styles.miniBarLightMuted} />
        </div>
      </div>
    </div>
  );
}

/**
 * Three-column Material Specimen Selector for Settings -> General -> Interface -> Appearance.
 */
export function ThemeSpecimenPicker({
  preference,
  systemTheme,
  onChange,
}: {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  onChange: (next: ThemePreference) => void;
}) {
  const options: Array<{ value: ThemePreference; title: string; subtitle: string }> = [
    {
      value: "system",
      title: "System",
      subtitle: systemTheme === "dark" ? "Currently dark" : "Currently light",
    },
    {
      value: "dark",
      title: "Dark",
      subtitle: "Forged Obsidian",
    },
    {
      value: "light",
      title: "Light",
      subtitle: "Archival Paper",
    },
  ];

  return (
    <RadioGroup
      aria-label="Appearance"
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
            <MiniaturePlate kind={opt.value} />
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

/**
 * Compact trigger that opens a minimal 3-option theme menu (System / Dark / Light).
 */
export function ThemeMenuTrigger({
  preference,
  systemTheme,
  onChange,
  triggerClassName,
  side = "top",
  align = "end",
  showLabel = false,
  iconSize = 14,
}: {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  onChange: (next: ThemePreference) => void;
  triggerClassName?: string;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  showLabel?: boolean;
  iconSize?: number;
}) {
  const label = themePreferenceLabel(preference);
  const title =
    preference === "system"
      ? `Appearance: System (${systemTheme === "dark" ? "Dark" : "Light"})`
      : `Appearance: ${label}`;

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
                    <span>{themePreferenceLabel(opt)}</span>
                  </span>
                  <span className={styles.menuItemRight}>
                    {opt === "system" && (
                      <span className={styles.menuItemMeta}>
                        {systemTheme === "dark" ? "Dark" : "Light"}
                      </span>
                    )}
                    <Menu.RadioItemIndicator className={styles.activeDot} />
                  </span>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
