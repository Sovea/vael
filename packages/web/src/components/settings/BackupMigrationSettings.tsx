import { HubMigrationSection } from "../HubMigrationSection.js";
import { StorageMaintenanceSection } from "../StorageMaintenanceSection.js";
import {
  SettingsPage,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

export function BackupMigrationSettings() {
  const highlightedId = useSettingHighlight();

  return (
    <SettingsPage
      title="Storage & Backup"
      subtitle="Inspect Hub and node disk usage, compact SQLite, prune merged task branches, or migrate this Hub."
      scopeLabel="Control plane"
    >
      <SettingsSection title="Storage & maintenance">
        <SettingsSheet>
          <StorageMaintenanceSection highlightedId={highlightedId} />
        </SettingsSheet>
      </SettingsSection>
      <SettingsSection title="Hub handoff & snapshots">
        <SettingsSheet>
          <HubMigrationSection highlightedId={highlightedId} />
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
