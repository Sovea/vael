import { HubMigrationSection } from "../HubMigrationSection.js";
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
      title="Backup & Migration"
      subtitle="Move this Hub cleanly to another machine or export and restore self-contained snapshots."
      scopeLabel="Control plane"
    >
      <SettingsSection title="Hub handoff & snapshots">
        <SettingsSheet>
          <HubMigrationSection highlightedId={highlightedId} />
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
