import { Dialog } from "@base-ui/react/dialog";
import { getLocalizedAttentionLabels, type LocalePreference, SUPPORTED_LOCALES } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import { deriveTaskAttention, TASK_ATTENTION_META } from "@vael/shared";
import {
  ArrowRightLeft,
  Bot,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  Monitor,
  Moon,
  Palette,
  PanelBottom,
  PanelLeft,
  Plus,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
} from "lucide-react";
import * as m from "motion/react-m";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  getComposerDraft,
  NEW_TASK_DRAFT_KEY,
  patchComposerDraft,
  subscribeComposerDrafts,
} from "../lib/composer-drafts.js";
import { getTaskPrimaryNodeId } from "../lib/machines.js";
import { CURATED_PALETTE_PRESETS, PALETTE_PRESET_ORDER } from "../lib/palette.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/command.module.css";
import ui from "../styles/ui.module.css";
import { VAEL_SPRING_SNAPPY } from "../ui/index.js";

interface PaletteItem {
  id: string;
  group: "Actions" | "Tasks";
  title: string;
  hint?: string;
  /** Additional bilingual search aliases (canonical English + native locale names). */
  searchText?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  onOpenAddRepo,
  sidebarCollapsed = false,
  onToggleSidebar,
  onToggleTerminal,
  onToggleTerminalDock,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenAddRepo?: () => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onToggleTerminal?: () => void;
  onToggleTerminalDock?: () => void;
}) {
  const { t } = useT();
  const tasks = useVaelStore((s) => s.tasks);
  const nodes = useVaelStore((s) => s.nodes);
  const nav = useVaelStore((s) => s.nav);
  const draftMode = useVaelStore((s) => s.draftMode);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const localePreference = useVaelStore((s) => s.localePreference);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const setLocalePreference = useVaelStore((s) => s.setLocalePreference);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const selectTask = useVaelStore((s) => s.selectTask);
  const openSettings = useVaelStore((s) => s.openSettings);
  const activeDraftKey =
    nav === "tasks" && !draftMode && selectedTaskId ? selectedTaskId : NEW_TASK_DRAFT_KEY;
  const activeDraft = useSyncExternalStore(
    subscribeComposerDrafts,
    () => getComposerDraft(activeDraftKey),
    () => getComposerDraft(activeDraftKey),
  );
  const activeTask = useMemo(
    () => (selectedTaskId ? (tasks.find((item) => item.id === selectedTaskId) ?? null) : null),
    [tasks, selectedTaskId],
  );
  const currentTargetNodeId =
    activeDraft.selectedNodeId || (activeTask ? getTaskPrimaryNodeId(activeTask) : null);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeItemLayoutId = useId();

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const resolvedThemeLabel =
      systemTheme === "dark"
        ? t("settings.appearance.theme.dark")
        : t("settings.appearance.theme.light");

    const actions: PaletteItem[] = [
      {
        id: "act:new-task",
        group: "Actions",
        title: t("fleet.palette.action.newTask"),
        hint: "⌘N",
        searchText: "new task create",
        icon: <Plus size={14} />,
        run: () => openNewTaskDraft(),
      },
      ...(nodes.length >= 2 && activeDraftKey === NEW_TASK_DRAFT_KEY
        ? nodes.map((node) => {
            const isActiveTarget = currentTargetNodeId === node.id;
            const dotColor =
              node.status === "online"
                ? "var(--status-active)"
                : node.status === "draining"
                  ? "var(--brand-gold)"
                  : "var(--text-muted)";
            return {
              id: `act:switch-node-${node.id}`,
              group: "Actions" as const,
              title: t("fleet.palette.action.switchTurnDevice", { machine: node.name }),
              hint: isActiveTarget
                ? t("common.status.active")
                : node.status !== "online"
                  ? node.status
                  : `${node.os} ${node.arch}`,
              searchText: `switch device machine node ${node.name} ${node.os} ${node.arch} 切换设备 机器`,
              icon: (
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    background: dotColor,
                    display: "inline-block",
                  }}
                />
              ),
              run: () => {
                patchComposerDraft(activeDraftKey, { selectedNodeId: node.id });
              },
            };
          })
        : []),
      ...(onToggleTerminal
        ? [
            {
              id: "act:toggle-terminal",
              group: "Actions" as const,
              title: t("fleet.palette.action.toggleTerminal"),
              hint: "Ctrl+`",
              searchText: "toggle terminal shell console",
              icon: <Terminal size={14} />,
              run: () => onToggleTerminal(),
            },
          ]
        : []),
      ...(onToggleTerminalDock
        ? [
            {
              id: "act:toggle-terminal-dock",
              group: "Actions" as const,
              title: t("fleet.palette.action.switchTerminalDock"),
              searchText: "switch terminal dock right bottom",
              icon: <PanelBottom size={14} />,
              run: () => onToggleTerminalDock(),
            },
          ]
        : []),
      ...(onToggleSidebar
        ? [
            {
              id: "act:toggle-sidebar",
              group: "Actions" as const,
              title: sidebarCollapsed
                ? t("fleet.palette.action.showSidebar")
                : t("fleet.palette.action.hideSidebar"),
              hint: "⌘B",
              searchText: "sidebar toggle show hide",
              icon: <PanelLeft size={14} />,
              run: () => onToggleSidebar(),
            },
          ]
        : []),
      ...(onOpenAddRepo
        ? [
            {
              id: "act:add-repo",
              group: "Actions" as const,
              title: t("fleet.palette.action.addRepo"),
              hint: t("fleet.palette.action.addRepoHint"),
              searchText: "add repository repo git clone",
              icon: <FolderPlus size={14} />,
              run: () => onOpenAddRepo(),
            },
          ]
        : []),
      {
        id: "act:providers",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.providers.label"),
        }),
        hint: t("settings.nav.providers.description"),
        searchText: "settings providers agents auth",
        icon: <Bot size={14} />,
        run: () => openSettings("providers"),
      },
      {
        id: "act:profiles",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.profiles.label"),
        }),
        hint: t("settings.nav.profiles.description"),
        searchText: "settings orchestrator profiles presets delegation",
        icon: <Layers size={14} />,
        run: () => openSettings("profiles"),
      },
      {
        id: "act:repos",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.repos.label"),
        }),
        hint: t("settings.nav.repos.description"),
        searchText: "settings repositories repos",
        icon: <FolderGit2 size={14} />,
        run: () => openSettings("repos"),
      },
      {
        id: "act:nodes",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.nodes.label"),
        }),
        hint: t("settings.nav.nodes.description"),
        searchText: "settings machines nodes proxy",
        icon: <Server size={14} />,
        run: () => openSettings("nodes"),
      },
      {
        id: "act:appearance",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.appearance.label"),
        }),
        hint: t("settings.nav.appearance.description"),
        searchText: "settings appearance language theme color palette",
        icon: <Palette size={14} />,
        run: () => openSettings("appearance"),
      },
      {
        id: "act:interface",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.interface.label"),
        }),
        hint: t("settings.nav.interface.description"),
        searchText: "settings interface shortcuts diff pwa push",
        icon: <SlidersHorizontal size={14} />,
        run: () => openSettings("interface"),
      },
      {
        id: "act:workspace",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.workspace.label"),
        }),
        hint: t("settings.nav.workspace.description"),
        searchText: "settings workspace git worktree attachments",
        icon: <GitBranch size={14} />,
        run: () => openSettings("workspace"),
      },
      {
        id: "act:system",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.system.label"),
        }),
        hint: t("settings.nav.system.description"),
        searchText: "settings system security updates token tls https",
        icon: <ShieldCheck size={14} />,
        run: () => openSettings("system"),
      },
      {
        id: "act:backup",
        group: "Actions",
        title: t("fleet.palette.action.settingsPrefix", {
          section: t("settings.nav.backup.label"),
        }),
        hint: t("settings.nav.backup.description"),
        searchText: "settings storage backup snapshot migration",
        icon: <ArrowRightLeft size={14} />,
        run: () => openSettings("backup"),
      },
      {
        id: "act:lang-system",
        group: "Actions",
        title: t("fleet.palette.action.languagePrefix", {
          language: t("common.language.system"),
        }),
        hint: localePreference === "system" ? t("common.status.active") : undefined,
        searchText: "language locale system auto 语言 跟随系统",
        icon: <Globe size={14} />,
        run: () => setLocalePreference("system"),
      },
      ...SUPPORTED_LOCALES.map((entry) => ({
        id: `act:lang-${entry.id}`,
        group: "Actions" as const,
        title: t("fleet.palette.action.languagePrefix", { language: entry.nativeName }),
        hint: localePreference === entry.id ? t("common.status.active") : entry.englishName,
        searchText: `language locale ${entry.id} ${entry.englishName} ${entry.nativeName} 语言`,
        icon: <Globe size={14} />,
        run: () => setLocalePreference(entry.id as LocalePreference),
      })),
      {
        id: "act:theme-system",
        group: "Actions",
        title: t("fleet.palette.action.themeSystem"),
        hint:
          themePreference === "system"
            ? t("fleet.palette.activeValue", { value: resolvedThemeLabel })
            : resolvedThemeLabel,
        searchText: "theme follow system appearance",
        icon: <Monitor size={14} />,
        run: () => setThemePreference("system"),
      },
      {
        id: "act:theme-dark",
        group: "Actions",
        title: t("fleet.palette.action.themeDark"),
        hint:
          themePreference === "dark"
            ? t("common.status.active")
            : t("settings.appearance.theme.darkSubtitle"),
        searchText: "theme dark mode",
        icon: <Moon size={14} />,
        run: () => setThemePreference("dark"),
      },
      {
        id: "act:theme-light",
        group: "Actions",
        title: t("fleet.palette.action.themeLight"),
        hint:
          themePreference === "light"
            ? t("common.status.active")
            : t("settings.appearance.theme.lightSubtitle"),
        searchText: "theme light mode",
        icon: <Sun size={14} />,
        run: () => setThemePreference("light"),
      },
      ...PALETTE_PRESET_ORDER.map((id) => {
        const preset = CURATED_PALETTE_PRESETS[id];
        const colors = preset[theme];
        return {
          id: `act:palette-${id}`,
          group: "Actions" as const,
          title: t("fleet.palette.action.palettePrefix", { name: preset.fullName }),
          hint: palettePreference.id === id ? t("common.status.active") : preset.subtitle,
          searchText: `palette color ${preset.fullName} ${preset.subtitle}`,
          icon: (
            <span
              style={{
                width: 11,
                height: 11,
                borderRadius: "50%",
                display: "inline-block",
                background: `linear-gradient(135deg, ${colors.theme} 0 54%, ${colors.companion} 54% 100%)`,
              }}
            />
          ),
          run: () => setPalettePreference({ ...palettePreference, id }),
        };
      }),
      {
        id: "act:palette-custom",
        group: "Actions",
        title: t("fleet.palette.action.paletteCustom"),
        hint:
          palettePreference.id === "custom"
            ? t("fleet.palette.activeValue", {
                value: `${Math.round(palettePreference.custom.hue)}°`,
              })
            : t("fleet.palette.action.paletteCustomHint"),
        searchText: "palette custom colors oklch",
        icon: <Palette size={14} />,
        run: () => {
          if (palettePreference.id !== "custom") {
            const seed = CURATED_PALETTE_PRESETS[palettePreference.id].seed;
            setPalettePreference({ id: "custom", custom: { ...seed } });
          }
          openSettings("appearance", { settingId: "appearance-palette" });
        },
      },
    ];

    const taskItems: PaletteItem[] = tasks.map((task) => {
      const attention = deriveTaskAttention(task);
      const attentionMeta = attention.primaryKind
        ? TASK_ATTENTION_META[attention.primaryKind]
        : null;
      const hint = attention.primaryKind
        ? getLocalizedAttentionLabels(attention.primaryKind, t).paletteHint
        : task.status.replace(/_/g, " ");
      const dotColor = attentionMeta
        ? attentionMeta.cssColorVar
        : task.status === "failed"
          ? "var(--status-failed)"
          : task.status === "active"
            ? "var(--status-active)"
            : "var(--status-closed)";
      return {
        id: `tsk:${task.id}`,
        group: "Tasks",
        title: task.title,
        hint,
        icon: (
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: dotColor,
            }}
          />
        ),
        run: () => selectTask(task.id),
      };
    });

    const q = query.trim().toLowerCase();
    const all = [...actions, ...taskItems];
    if (!q) return all;
    return all.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.hint?.toLowerCase().includes(q) ?? false) ||
        (item.searchText?.toLowerCase().includes(q) ?? false),
    );
  }, [
    t,
    tasks,
    nodes,
    activeDraftKey,
    currentTargetNodeId,
    theme,
    themePreference,
    systemTheme,
    palettePreference,
    localePreference,
    query,
    openNewTaskDraft,
    openSettings,
    setThemePreference,
    setPalettePreference,
    setLocalePreference,
    selectTask,
    onOpenAddRepo,
    sidebarCollapsed,
    onToggleSidebar,
    onToggleTerminal,
    onToggleTerminalDock,
  ]);

  const clampedIndex = items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1);

  function executeItem(item: PaletteItem | undefined) {
    if (!item) return;
    item.run();
    onOpenChange(false);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (items.length === 0 ? 0 : (i + 1) % items.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (items.length === 0 ? 0 : (i - 1 + items.length) % items.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeItem(items[clampedIndex]);
    }
  }

  const actionsGroup = items.filter((i) => i.group === "Actions");
  const tasksGroup = items.filter((i) => i.group === "Tasks");

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={styles.backdrop} />
        <Dialog.Popup className={styles.popup}>
          <div className={styles.searchRow}>
            <Search size={15} color="var(--text-muted)" />
            <input
              ref={inputRef}
              className={styles.searchInput}
              placeholder={t("fleet.palette.placeholder")}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
            <span className={ui.kbd}>Esc</span>
          </div>

          <div className={styles.list}>
            {items.length === 0 ? (
              <div
                style={{
                  padding: "24px 12px",
                  textAlign: "center",
                  fontSize: 13,
                  color: "var(--text-muted)",
                }}
              >
                {t("fleet.palette.empty")}
              </div>
            ) : (
              <>
                {actionsGroup.length > 0 && (
                  <>
                    <div className={styles.groupLabel}>{t("fleet.palette.group.actions")}</div>
                    {actionsGroup.map((item) => {
                      const idx = items.indexOf(item);
                      const isActive = idx === clampedIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={styles.item}
                          data-active={isActive}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => executeItem(item)}
                        >
                          {isActive && (
                            <m.span
                              layoutId={activeItemLayoutId}
                              className={styles.itemActiveBg}
                              transition={VAEL_SPRING_SNAPPY}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.itemLeft}>
                            {item.icon}
                            <span className={styles.itemTitle}>{item.title}</span>
                          </span>
                          {item.hint && <span className={styles.itemHint}>{item.hint}</span>}
                        </button>
                      );
                    })}
                  </>
                )}

                {tasksGroup.length > 0 && (
                  <>
                    <div className={styles.groupLabel}>{t("fleet.palette.group.tasks")}</div>
                    {tasksGroup.map((item) => {
                      const idx = items.indexOf(item);
                      const isActive = idx === clampedIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={styles.item}
                          data-active={isActive}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => executeItem(item)}
                        >
                          {isActive && (
                            <m.span
                              layoutId={activeItemLayoutId}
                              className={styles.itemActiveBg}
                              transition={VAEL_SPRING_SNAPPY}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.itemLeft}>
                            {item.icon}
                            <span className={styles.itemTitle}>{item.title}</span>
                          </span>
                          {item.hint && <span className={styles.itemHint}>{item.hint}</span>}
                        </button>
                      );
                    })}
                  </>
                )}
              </>
            )}
          </div>

          <div className={styles.footer}>
            <span>{t("fleet.palette.footerNav")}</span>
            <span>{t("fleet.palette.footerNewTask")}</span>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
