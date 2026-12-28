import type { Translator, VaelMessageCatalog } from "@vael/i18n";

export type SettingsTab =
  | "providers"
  | "profiles"
  | "repos"
  | "nodes"
  | "appearance"
  | "interface"
  | "workspace"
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

export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroupId; label: string }> = [
  { id: "fleet", label: "Fleet" },
  { id: "preferences", label: "Preferences" },
  { id: "hub", label: "Hub" },
];

export const SETTINGS_NAV_ITEMS: ReadonlyArray<SettingsNavItem> = [
  {
    id: "providers",
    group: "fleet",
    label: "Providers",
    shortLabel: "Providers",
    description: "ACP coding agents, authentication, and model catalogs.",
    scope: "fleet",
  },
  {
    id: "profiles",
    group: "fleet",
    label: "Orchestrator",
    shortLabel: "Orchestrator",
    description: "Delegation policy, ready fleet, and execution presets.",
    scope: "fleet",
  },
  {
    id: "repos",
    group: "fleet",
    label: "Repositories",
    shortLabel: "Repos",
    description: "Indexed repositories, branches, and cross-repo topology.",
    scope: "fleet",
  },
  {
    id: "nodes",
    group: "fleet",
    label: "Machines",
    shortLabel: "Machines",
    description: "Connected execution nodes, pairing, and network proxies.",
    scope: "fleet",
  },
  {
    id: "appearance",
    group: "preferences",
    label: "Appearance",
    shortLabel: "Appearance",
    description:
      "Display language, theme mode, and calibrated OKLCH color palette for this browser.",
    scope: "browser",
  },
  {
    id: "interface",
    group: "preferences",
    label: "Interface",
    shortLabel: "Interface",
    description: "Composer shortcuts, diff viewer defaults, app install, and notifications.",
    scope: "browser",
  },
  {
    id: "workspace",
    group: "preferences",
    label: "Workspace",
    shortLabel: "Workspace",
    description: "Git worktree defaults, attachment ceilings, utility model, and run behavior.",
    scope: "hub",
  },
  {
    id: "system",
    group: "hub",
    label: "System & Security",
    shortLabel: "System",
    description: "Server version, updates, hub bearer token, and HTTPS certificates.",
    scope: "hub",
  },
  {
    id: "backup",
    group: "hub",
    label: "Storage & Backup",
    shortLabel: "Storage",
    description:
      "Inspect Hub and node disk usage, compact SQLite, prune merged branches, or transfer snapshots.",
    scope: "hub",
  },
];

export const SETTINGS_NAV_BY_ID: Readonly<Record<SettingsTab, SettingsNavItem>> =
  SETTINGS_NAV_ITEMS.reduce(
    (acc, item) => {
      acc[item.id] = item;
      return acc;
    },
    {} as Record<SettingsTab, SettingsNavItem>,
  );

const VALID_SETTINGS_TABS = new Set<SettingsTab>(SETTINGS_NAV_ITEMS.map((item) => item.id));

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

/**
 * Searchable index of every setting across all panes so users can jump straight
 * to any control regardless of which group it lives in.
 */
export const SETTINGS_DIRECTORY: ReadonlyArray<SettingsDirectoryEntry> = [
  // Fleet
  {
    id: "fleet-providers",
    tab: "providers",
    title: "Providers & agent authentication",
    description: "Install, authenticate, and configure ACP coding agents per machine.",
    keywords: ["provider", "agent", "acp", "claude", "codex", "gemini", "api key", "auth", "model"],
    scope: "fleet",
  },
  {
    id: "fleet-orchestrator",
    tab: "profiles",
    title: "Orchestrator & delegation presets",
    description: "Delegation policy, schedulable model families, and custom worker presets.",
    keywords: ["orchestrator", "preset", "profile", "delegation", "policy", "subagent", "routing"],
    scope: "fleet",
  },
  {
    id: "fleet-repos",
    tab: "repos",
    title: "Repositories & topology",
    description: "Manage indexed repositories, default branches, and env copy patterns.",
    keywords: ["repo", "repository", "git", "topology", "env", "branch", "clone"],
    scope: "fleet",
  },
  {
    id: "fleet-nodes",
    tab: "nodes",
    title: "Connected machines & proxies",
    description: "Pair remote execution nodes, configure HTTP proxies, and upgrade nodes.",
    keywords: ["machine", "node", "pair", "proxy", "ssh", "remote", "worker", "fleet"],
    scope: "fleet",
  },

  // Appearance
  {
    id: "appearance-language",
    tab: "appearance",
    title: "Display language",
    description: "Switch the UI display language or follow your OS / browser locale.",
    keywords: ["language", "locale", "i18n", "chinese", "english", "translation"],
    scope: "browser",
  },
  {
    id: "appearance-theme",
    tab: "appearance",
    title: "Theme mode",
    description: "Choose dark, light, or follow your operating system.",
    keywords: ["theme", "dark", "light", "system", "appearance", "mode"],
    scope: "browser",
  },
  {
    id: "appearance-palette",
    tab: "appearance",
    title: "Color palette & OKLCH customizer",
    description: "Select a curated palette preset or tune a custom accent hue.",
    keywords: ["color", "palette", "accent", "oklch", "hue", "custom", "velvet", "contrast"],
    scope: "browser",
  },

  // Interface
  {
    id: "interface-send-shortcut",
    tab: "interface",
    title: "Send message shortcut",
    description: "Choose whether Enter or Cmd/Ctrl+Enter sends messages in the composer.",
    keywords: ["send", "enter", "shortcut", "keyboard", "composer", "cmd", "ctrl", "newline"],
    scope: "browser",
  },
  {
    id: "interface-diff-expand",
    tab: "interface",
    title: "Diff default file expansion",
    description: "Control whether changed files start expanded, collapsed, or auto.",
    keywords: ["diff", "expand", "collapse", "patch", "files", "review"],
    scope: "browser",
  },
  {
    id: "interface-diff-layout",
    tab: "interface",
    title: "Default diff layout",
    description: "Switch between unified inline diffs and split side-by-side comparison.",
    keywords: ["diff", "layout", "unified", "split", "side by side", "viewer"],
    scope: "browser",
  },
  {
    id: "interface-side-panel",
    tab: "interface",
    title: "Side panel tabs",
    description: "Reset remembered inspector tabs back to the tool picker.",
    keywords: ["side panel", "inspector", "tabs", "reset", "drawer"],
    scope: "browser",
  },
  {
    id: "interface-pwa",
    tab: "interface",
    title: "Desktop & mobile app (PWA)",
    description: "Install as a standalone app on your Dock, Taskbar, or Home Screen.",
    keywords: ["pwa", "install", "app", "desktop", "mobile", "dock", "home screen", "safari"],
    scope: "browser",
  },
  {
    id: "interface-push",
    tab: "interface",
    title: "Background push notifications",
    description: "Receive alerts when agents need decisions, approvals, or finish tasks.",
    keywords: ["push", "notification", "alert", "bell", "web push", "test", "device"],
    scope: "browser",
  },

  // Workspace
  {
    id: "workspace-mount-mode",
    tab: "workspace",
    title: "Default repository mount mode",
    description: "Work in your local directory or always create an isolated Git worktree.",
    keywords: ["mount", "worktree", "direct", "local directory", "git", "branch", "isolation"],
    scope: "hub",
  },
  {
    id: "workspace-base-branch",
    tab: "workspace",
    title: "Default base branch for worktrees",
    description: "Start new worktrees from the checked-out branch or remote default branch.",
    keywords: ["base", "branch", "worktree", "origin", "main", "head", "git"],
    scope: "hub",
  },
  {
    id: "workspace-fetch-remote",
    tab: "workspace",
    title: "Fetch remote refs before mounting",
    description: "Run a fast best-effort git fetch before branching a new worktree.",
    keywords: ["fetch", "remote", "git", "refs", "mount", "sync"],
    scope: "hub",
  },
  {
    id: "workspace-attachment-size",
    tab: "workspace",
    title: "Maximum attachment size",
    description: "Per-file upload size limit enforced by both the browser and daemon.",
    keywords: ["attachment", "upload", "file", "size", "mb", "gb", "limit"],
    scope: "hub",
  },
  {
    id: "workspace-attachment-count",
    tab: "workspace",
    title: "Attachments per turn",
    description: "Maximum number of files allowed in a single message.",
    keywords: ["attachment", "count", "files", "turn", "limit", "manifest"],
    scope: "hub",
  },
  {
    id: "workspace-utility-model",
    tab: "workspace",
    title: "Utility model & dynamic titles",
    description: "Lightweight model used for automatic task titles and background summaries.",
    keywords: ["utility", "title", "naming", "summary", "model", "auto", "background"],
    scope: "hub",
  },
  {
    id: "workspace-auto-resume",
    tab: "workspace",
    title: "Auto-resume interrupted runs",
    description: "Automatically resume active runs after a node restarts or reboots.",
    keywords: ["resume", "restart", "reboot", "interrupted", "resilience", "recovery"],
    scope: "hub",
  },
  {
    id: "workspace-counsel",
    tab: "workspace",
    title: "Counsel (Experimental)",
    description: "Ask models from other families for independent second opinions.",
    keywords: ["counsel", "experimental", "second opinion", "multi model", "families"],
    scope: "hub",
  },

  // System & Security
  {
    id: "system-updates",
    tab: "system",
    title: "Server version & updates",
    description: "Check for new releases, protocol version, and apply Hub updates.",
    keywords: ["server", "version", "update", "upgrade", "registry", "protocol", "build"],
    scope: "hub",
  },
  {
    id: "system-hub-auth",
    tab: "system",
    title: "Hub authentication",
    description: "Manage or rotate the bearer token stored in this browser.",
    keywords: ["auth", "token", "bearer", "security", "password", "sign out", "login"],
    scope: "hub",
  },
  {
    id: "system-tls",
    tab: "system",
    title: "HTTPS & TLS certificates",
    description: "Inspect certificate validity, hot-reload PEM files, or enable native TLS.",
    keywords: ["https", "tls", "ssl", "certificate", "cert", "pem", "wss", "reload"],
    scope: "hub",
  },

  // Storage & Backup
  {
    id: "storage-maintenance",
    tab: "backup",
    title: "Storage & maintenance",
    description:
      "Inspect Hub SQLite and per-node disk usage, compact transcripts, and prune merged Vael branches.",
    keywords: [
      "storage",
      "disk",
      "sqlite",
      "vacuum",
      "compact",
      "branches",
      "worktree",
      "cleanup",
      "prune",
      "transcript",
    ],
    scope: "hub",
  },
  {
    id: "backup-handoff",
    tab: "backup",
    title: "Hub migration & handoff",
    description: "Transfer tasks, repos, and attachments server-to-server to a new Hub.",
    keywords: ["migrate", "migration", "handoff", "transfer", "receive", "qr", "move hub"],
    scope: "hub",
  },
  {
    id: "backup-snapshot",
    tab: "backup",
    title: "Manual Hub snapshot (.vael-hub)",
    description: "Export or import a self-contained SQLite and attachment archive.",
    keywords: ["backup", "snapshot", "export", "import", "restore", "vael-hub", "sqlite"],
    scope: "hub",
  },
];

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
  | "workspaceUtilityModel"
  | "workspaceAutoResume"
  | "workspaceCounsel"
  | "systemUpdates"
  | "systemHubAuth"
  | "systemTls"
  | "storageMaintenance"
  | "backupHandoff"
  | "backupSnapshot";

const DIRECTORY_I18N_KEY_BY_ID: Readonly<Record<string, DirectoryKeyBase>> = {
  "fleet-providers": "fleetProviders",
  "fleet-orchestrator": "fleetOrchestrator",
  "fleet-repos": "fleetRepos",
  "fleet-nodes": "fleetNodes",
  "appearance-language": "appearanceLanguage",
  "appearance-theme": "appearanceTheme",
  "appearance-palette": "appearancePalette",
  "interface-send-shortcut": "interfaceSendShortcut",
  "interface-diff-expand": "interfaceDiffExpand",
  "interface-diff-layout": "interfaceDiffLayout",
  "interface-side-panel": "interfaceSidePanel",
  "interface-pwa": "interfacePwa",
  "interface-push": "interfacePush",
  "workspace-mount-mode": "workspaceMountMode",
  "workspace-base-branch": "workspaceBaseBranch",
  "workspace-fetch-remote": "workspaceFetchRemote",
  "workspace-attachment-size": "workspaceAttachmentSize",
  "workspace-attachment-count": "workspaceAttachmentCount",
  "workspace-utility-model": "workspaceUtilityModel",
  "workspace-auto-resume": "workspaceAutoResume",
  "workspace-counsel": "workspaceCounsel",
  "system-updates": "systemUpdates",
  "system-hub-auth": "systemHubAuth",
  "system-tls": "systemTls",
  "storage-maintenance": "storageMaintenance",
  "backup-handoff": "backupHandoff",
  "backup-snapshot": "backupSnapshot",
};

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
  return SETTINGS_NAV_ITEMS.map((item) => ({
    ...item,
    label: t(`settings.nav.${item.id}.label`),
    shortLabel: t(`settings.nav.${item.id}.shortLabel`),
    description: t(`settings.nav.${item.id}.description`),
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

export function getLocalizedSettingsDirectory(
  t: SettingsTranslateFn,
): ReadonlyArray<SettingsDirectoryEntry> {
  return SETTINGS_DIRECTORY.map((entry) => {
    const keyBase = DIRECTORY_I18N_KEY_BY_ID[entry.id];
    if (!keyBase) return entry;
    const localizedKeywords = t(`settings.directory.${keyBase}.keywords`)
      .split(/\s+/)
      .filter(Boolean);
    return {
      ...entry,
      title: t(`settings.directory.${keyBase}.title`),
      description: t(`settings.directory.${keyBase}.description`),
      // Keep BOTH localized and canonical English keywords so technical terms like "tls" or "proxy"
      // always match regardless of active UI language.
      keywords: [...new Set([...localizedKeywords, ...entry.keywords])],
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
