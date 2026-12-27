import { CURATED_PALETTE_PRESETS } from "../../lib/palette.js";
import { useVaelStore } from "../../store/vael-store.js";
import { Button } from "../../ui/index.js";
import { PalettePicker, ThemeSpecimenPicker } from "../ThemeControls.js";
import {
  SettingsPage,
  SettingsRowStack,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

export function AppearanceSettings() {
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const highlightedId = useSettingHighlight();

  return (
    <SettingsPage
      title="Appearance"
      subtitle="Personalize theme mode and accent palette for this browser."
      scopeLabel="This browser"
    >
      <SettingsSection title="Theme">
        <SettingsSheet>
          <SettingsRowStack
            settingId="appearance-theme"
            highlightedId={highlightedId}
            title="Mode"
            description="Follow your operating system or lock dark or light surfaces."
          >
            <ThemeSpecimenPicker
              preference={themePreference}
              systemTheme={systemTheme}
              palettePreference={palettePreference}
              onChange={setThemePreference}
            />
          </SettingsRowStack>
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title="Color palette">
        <SettingsSheet>
          <SettingsRowStack
            settingId="appearance-palette"
            highlightedId={highlightedId}
            title="Accent & surface tint"
            description="Pick a calibrated preset or tune a custom OKLCH hue with automatic WCAG AA contrast."
            headerAction={
              palettePreference.id !== "custom" ? (
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => {
                    if (palettePreference.id === "custom") return;
                    const seed = CURATED_PALETTE_PRESETS[palettePreference.id].seed;
                    setPalettePreference({ id: "custom", custom: { ...seed } });
                  }}
                >
                  Customize…
                </Button>
              ) : undefined
            }
          >
            <PalettePicker
              preference={palettePreference}
              resolvedTheme={theme}
              onChange={setPalettePreference}
            />
          </SettingsRowStack>
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
