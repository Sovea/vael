import { createTranslator, type Translator, type VaelMessageCatalog } from "@vael/i18n";
import { webEnMessages } from "@vael/i18n/web";
import { BRAND } from "@vael/shared";

export type SettingsTab =
  | "providers"
  | "profiles"
  | "repos"
  | "nodes"
  | "appearance"
  | "interface"
  | "workspace"
  | "bots"
  | "system"
  | "backup";

export type SettingsGroupId = "fleet" | "preferences" | "hub";

export type SettingsScope = "fleet" | "browser" | "hub";

export interface SettingsNavItem {
  id: SettingsTab;
  group: SettingsGroupId;
  label: string;
  shortLabel: string;
  description: string;
  scope: SettingsScope;
}

export interface SettingsDirectoryEntry {
  id: string;
  tab: SettingsTab;
  title: string;
  description: string;
  keywords: readonly string[];
  scope: SettingsScope;
}

type SettingsTranslateFn = Translator<VaelMessageCatalog>["t"];

type DirectoryKeyBase =
  | "fleetProviders"
  | "fleetOrchestrator"
  | "fleetRepos"
  | "fleetNodes"
  | "appearanceLanguage"
  | "appearanceTheme"
  | "appearancePalette"
  | "interfaceSendShortcut"
  | "interfaceDiffExpand"
  | "interfaceDiffLayout"
  | "interfaceSidePanel"
  | "interfacePwa"
  | "interfacePush"
  | "workspaceMountMode"
  | "workspaceBaseBranch"
  | "workspaceFetchRemote"
  | "workspaceAttachmentSize"
  | "workspaceAttachmentCount"
  | "workspaceFileDownloadSize"
  | "workspaceUtilityModel"
  | "workspaceAutoResume"
  | "workspaceCounsel"
  | "hubBots"
  | "systemUpdates"
  | "systemHubAuth"
  | "systemTls"
  | "storageMaintenance"
  | "backupHandoff"
  | "backupSnapshot";

interface SettingsNavSpec {
  readonly id: SettingsTab;
  readonly group: SettingsGroupId;
  readonly scope: SettingsScope;
}

interface SettingsDirectorySpec {
  readonly id: string;
  readonly tab: SettingsTab;
  readonly scope: SettingsScope;
  readonly keyBase: DirectoryKeyBase;
}

const SETTINGS_NAV_SPECS: ReadonlyArray<SettingsNavSpec> = [
  { id: "providers", group: "fleet", scope: "fleet" },
  { id: "profiles", group: "fleet", scope: "fleet" },
  { id: "repos", group: "fleet", scope: "fleet" },
  { id: "nodes", group: "fleet", scope: "fleet" },
  { id: "appearance", group: "preferences", scope: "hub" },
  { id: "interface", group: "preferences", scope: "hub" },
  { id: "workspace", group: "preferences", scope: "hub" },
  { id: "bots", group: "hub", scope: "hub" },
  { id: "system", group: "hub", scope: "hub" },
  { id: "backup", group: "hub", scope: "hub" },
];

const SETTINGS_DIRECTORY_SPECS: ReadonlyArray<SettingsDirectorySpec> = [
  { id: "fleet-providers", tab: "providers", scope: "fleet", keyBase: "fleetProviders" },
  { id: "fleet-orchestrator", tab: "profiles", scope: "fleet", keyBase: "fleetOrchestrator" },
  { id: "fleet-repos", tab: "repos", scope: "fleet", keyBase: "fleetRepos" },
  { id: "fleet-nodes", tab: "nodes", scope: "fleet", keyBase: "fleetNodes" },
  { id: "appearance-language", tab: "appearance", scope: "hub", keyBase: "appearanceLanguage" },
  { id: "appearance-theme", tab: "appearance", scope: "hub", keyBase: "appearanceTheme" },
  { id: "appearance-palette", tab: "appearance", scope: "hub", keyBase: "appearancePalette" },
  {
    id: "interface-send-shortcut",
    tab: "interface",
    scope: "hub",
    keyBase: "interfaceSendShortcut",
  },
  {
    id: "interface-diff-expand",
    tab: "interface",
    scope: "hub",
    keyBase: "interfaceDiffExpand",
  },
  {
    id: "interface-diff-layout",
    tab: "interface",
    scope: "hub",
    keyBase: "interfaceDiffLayout",
  },
  {
    id: "interface-side-panel",
    tab: "interface",
    scope: "browser",
    keyBase: "interfaceSidePanel",
  },
  { id: "interface-pwa", tab: "interface", scope: "browser", keyBase: "interfacePwa" },
  { id: "interface-push", tab: "interface", scope: "browser", keyBase: "interfacePush" },
  { id: "workspace-mount-mode", tab: "workspace", scope: "hub", keyBase: "workspaceMountMode" },
  { id: "workspace-base-branch", tab: "workspace", scope: "hub", keyBase: "workspaceBaseBranch" },
  {
    id: "workspace-fetch-remote",
    tab: "workspace",
    scope: "hub",
    keyBase: "workspaceFetchRemote",
  },
  {
    id: "workspace-attachment-size",
    tab: "workspace",
    scope: "hub",
    keyBase: "workspaceAttachmentSize",
  },
  {
    id: "workspace-attachment-count",
    tab: "workspace",
    scope: "hub",
    keyBase: "workspaceAttachmentCount",
  },
  {
    id: "workspace-file-download-size",
    tab: "workspace",
    scope: "hub",
    keyBase: "workspaceFileDownloadSize",
  },
  {
    id: "workspace-utility-model",
    tab: "workspace",
    scope: "hub",
    keyBase: "workspaceUtilityModel",
  },
  { id: "workspace-auto-resume", tab: "workspace", scope: "hub", keyBase: "workspaceAutoResume" },
  { id: "workspace-counsel", tab: "workspace", scope: "hub", keyBase: "workspaceCounsel" },
  { id: "hub-bots", tab: "bots", scope: "hub", keyBase: "hubBots" },
  { id: "system-updates", tab: "system", scope: "hub", keyBase: "systemUpdates" },
  { id: "system-hub-auth", tab: "system", scope: "hub", keyBase: "systemHubAuth" },
  { id: "system-tls", tab: "system", scope: "hub", keyBase: "systemTls" },
  { id: "storage-maintenance", tab: "backup", scope: "hub", keyBase: "storageMaintenance" },
  { id: "backup-handoff", tab: "backup", scope: "hub", keyBase: "backupHandoff" },
  { id: "backup-snapshot", tab: "backup", scope: "hub", keyBase: "backupSnapshot" },
];

/** Canonical English translator derived directly from `@vael/i18n/web` (single source of truth). */
const canonicalEnT: SettingsTranslateFn = createTranslator({
  locale: "en",
  messages: webEnMessages,
  fallbackMessages: webEnMessages,
  brand: BRAND,
}).t as unknown as SettingsTranslateFn;

export function getLocalizedSettingsGroups(
  t: SettingsTranslateFn,
): ReadonlyArray<{ id: SettingsGroupId; label: string }> {
  return [
    { id: "fleet", label: t("settings.groups.fleet") },
    { id: "preferences", label: t("settings.groups.preferences") },
    { id: "hub", label: t("settings.groups.hub") },
  ];
}

export function getLocalizedSettingsNavItems(
  t: SettingsTranslateFn,
): ReadonlyArray<SettingsNavItem> {
  return SETTINGS_NAV_SPECS.map((spec) => ({
    ...spec,
    label: t(`settings.nav.${spec.id}.label`),
    shortLabel: t(`settings.nav.${spec.id}.shortLabel`),
    description: t(`settings.nav.${spec.id}.description`),
  }));
}

export function getLocalizedSettingsNavById(
  t: SettingsTranslateFn,
): Readonly<Record<SettingsTab, SettingsNavItem>> {
  return getLocalizedSettingsNavItems(t).reduce(
    (acc, item) => {
      acc[item.id] = item;
      return acc;
    },
    {} as Record<SettingsTab, SettingsNavItem>,
  );
}

export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroupId; label: string }> =
  getLocalizedSettingsGroups(canonicalEnT);

export const SETTINGS_NAV_ITEMS: ReadonlyArray<SettingsNavItem> =
  getLocalizedSettingsNavItems(canonicalEnT);

export const SETTINGS_NAV_BY_ID: Readonly<Record<SettingsTab, SettingsNavItem>> =
  getLocalizedSettingsNavById(canonicalEnT);

const VALID_SETTINGS_TABS = new Set<SettingsTab>(SETTINGS_NAV_SPECS.map((spec) => spec.id));

/**
 * Normalizes a persisted or URL settings tab value, mapping legacy tab IDs
 * ("general", "preferences") cleanly to their new focused sections.
 */
export function normalizeSettingsTab(raw: unknown): SettingsTab | null {
  if (raw === "general") return "system";
  if (raw === "preferences") return "appearance";
  if (typeof raw === "string" && VALID_SETTINGS_TABS.has(raw as SettingsTab)) {
    return raw as SettingsTab;
  }
  return null;
}

export const SETTINGS_DIRECTORY: ReadonlyArray<SettingsDirectoryEntry> =
  SETTINGS_DIRECTORY_SPECS.map((spec) => ({
    id: spec.id,
    tab: spec.tab,
    scope: spec.scope,
    title: canonicalEnT(`settings.directory.${spec.keyBase}.title`),
    description: canonicalEnT(`settings.directory.${spec.keyBase}.description`),
    keywords: canonicalEnT(`settings.directory.${spec.keyBase}.keywords`)
      .split(/\s+/)
      .filter(Boolean),
  }));

export function getLocalizedSettingsDirectory(
  t: SettingsTranslateFn,
): ReadonlyArray<SettingsDirectoryEntry> {
  return SETTINGS_DIRECTORY_SPECS.map((spec, idx) => {
    const canonicalEntry = SETTINGS_DIRECTORY[idx];
    const localizedKeywords = t(`settings.directory.${spec.keyBase}.keywords`)
      .split(/\s+/)
      .filter(Boolean);
    return {
      id: spec.id,
      tab: spec.tab,
      scope: spec.scope,
      title: t(`settings.directory.${spec.keyBase}.title`),
      description: t(`settings.directory.${spec.keyBase}.description`),
      // Keep BOTH localized and canonical English keywords so technical terms like "tls" or "proxy"
      // always match regardless of active UI language.
      keywords: [...new Set([...localizedKeywords, ...(canonicalEntry?.keywords ?? [])])],
    };
  });
}

export interface SettingsSearchMatch {
  entry: SettingsDirectoryEntry;
  score: number;
}

/**
 * Scores and ranks settings directory entries for instant settings search.
 * When `t` is supplied, displays localized copy and matches against BOTH the active locale
 * and canonical English titles/keywords (bilingual search).
 */
export function searchSettings(query: string, t?: SettingsTranslateFn): SettingsSearchMatch[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const directory = t ? getLocalizedSettingsDirectory(t) : SETTINGS_DIRECTORY;
  const navById = t ? getLocalizedSettingsNavById(t) : SETTINGS_NAV_BY_ID;

  const results: SettingsSearchMatch[] = [];
  for (let i = 0; i < directory.length; i += 1) {
    const entry = directory[i];
    const canonicalEntry = SETTINGS_DIRECTORY[i];
    if (!entry) continue;

    const tabMeta = navById[entry.tab];
    const canonicalTabMeta = SETTINGS_NAV_BY_ID[entry.tab];
    const titleLower = entry.title.toLowerCase();
    const canonicalTitleLower = canonicalEntry?.title.toLowerCase() ?? "";
    const descLower = entry.description.toLowerCase();
    const tabLower = `${tabMeta.label.toLowerCase()} ${canonicalTabMeta.label.toLowerCase()}`;
    const keywordsJoined = entry.keywords.join(" ").toLowerCase();
    const haystack = `${titleLower} ${canonicalTitleLower} ${descLower} ${tabLower} ${keywordsJoined}`;

    let matchedAll = true;
    let score = 0;

    for (const token of tokens) {
      if (!haystack.includes(token)) {
        matchedAll = false;
        break;
      }
      if (titleLower === token || canonicalTitleLower === token) {
        score += 120;
      } else if (titleLower.startsWith(token) || canonicalTitleLower.startsWith(token)) {
        score += 75;
      } else if (titleLower.includes(token) || canonicalTitleLower.includes(token)) {
        score += 50;
      } else if (entry.keywords.some((k) => k.toLowerCase().startsWith(token))) {
        score += 36;
      } else if (tabLower.includes(token)) {
        score += 24;
      } else if (keywordsJoined.includes(token)) {
        score += 18;
      } else {
        score += 10;
      }
    }

    if (matchedAll) {
      results.push({ entry, score });
    }
  }

  return results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.entry.title.localeCompare(b.entry.title);
  });
}
