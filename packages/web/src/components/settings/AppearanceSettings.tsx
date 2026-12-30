import {
  getLocaleDefinition,
  isLocalePreference,
  type LocalePreference,
  SUPPORTED_LOCALES,
} from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import { Globe } from "lucide-react";
import { resolveBrowserLocale } from "../../lib/locale.js";
import { CURATED_PALETTE_PRESETS } from "../../lib/palette.js";
import { useVaelStore } from "../../store/vael-store.js";
import { Button, Select } from "../../ui/index.js";
import { PalettePicker, ThemeSpecimenPicker } from "../ThemeControls.js";
import {
  SettingsPage,
  SettingsRow,
  SettingsRowStack,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

export function AppearanceSettings() {
  const { t } = useT();
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const localePreference = useVaelStore((s) => s.localePreference);
  const setLocalePreference = useVaelStore((s) => s.setLocalePreference);
  const highlightedId = useSettingHighlight();

  const detectedSystemLocale = resolveBrowserLocale("system");
  const detectedLabel = getLocaleDefinition(detectedSystemLocale).nativeName;

  const languageOptions: Array<{ value: LocalePreference; label: string }> = [
    {
      value: "system",
      label: t("settings.appearance.language.followSystem", { detected: detectedLabel }),
    },
    ...SUPPORTED_LOCALES.map((entry) => ({
      value: entry.id as LocalePreference,
      label: entry.nativeName,
    })),
  ];

  return (
    <SettingsPage
      title={t("settings.appearance.title")}
      subtitle={t("settings.appearance.subtitle")}
      scopeLabel={t("settings.scope.hubSynced")}
    >
      <SettingsSection title={t("settings.appearance.language.sectionTitle")}>
        <SettingsSheet>
          <SettingsRow
            settingId="appearance-language"
            highlightedId={highlightedId}
            icon={<Globe size={14} />}
            title={t("settings.appearance.language.title")}
            description={t("settings.appearance.language.description")}
            control={
              <Select
                value={localePreference}
                options={languageOptions}
                onChange={(next) => {
                  if (isLocalePreference(next)) setLocalePreference(next);
                }}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title={t("settings.appearance.theme.sectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="appearance-theme"
            highlightedId={highlightedId}
            title={t("settings.appearance.theme.title")}
            description={t("settings.appearance.theme.description")}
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

      <SettingsSection title={t("settings.appearance.palette.sectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="appearance-palette"
            highlightedId={highlightedId}
            title={t("settings.appearance.palette.title")}
            description={t("settings.appearance.palette.description")}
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
                  {t("common.actions.customize")}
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
