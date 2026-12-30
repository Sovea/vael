import { useT } from "@vael/i18n/react";
import { HubMigrationSection } from "../HubMigrationSection.js";
import { StorageMaintenanceSection } from "../StorageMaintenanceSection.js";
import {
  SettingsPage,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

export function BackupMigrationSettings() {
  const { t } = useT();
  const highlightedId = useSettingHighlight();

  return (
    <SettingsPage
      title={t("settings.backup.title")}
      subtitle={t("settings.backup.subtitle")}
      scopeLabel={t("settings.scope.controlPlane")}
    >
      <SettingsSection title={t("settings.backup.storageSectionTitle")}>
        <SettingsSheet>
          <StorageMaintenanceSection highlightedId={highlightedId} />
        </SettingsSheet>
      </SettingsSection>
      <SettingsSection title={t("settings.backup.handoffSectionTitle")}>
        <SettingsSheet>
          <HubMigrationSection highlightedId={highlightedId} />
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
