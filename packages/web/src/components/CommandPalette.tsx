import { Dialog } from "@base-ui/react/dialog";
import { deriveTaskAttention, TASK_ATTENTION_META } from "@vael/shared";
import {
  ArrowRightLeft,
  Bot,
  FolderGit2,
  FolderPlus,
  GitBranch,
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
import { useEffect, useId, useMemo, useRef, useState } from "react";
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
  const tasks = useVaelStore((s) => s.tasks);
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const selectTask = useVaelStore((s) => s.selectTask);
  const openSettings = useVaelStore((s) => s.openSettings);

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
    const actions: PaletteItem[] = [
      {
        id: "act:new-task",
        group: "Actions",
        title: "New task",
        hint: "⌘N",
        icon: <Plus size={14} />,
        run: () => openNewTaskDraft(),
      },
      ...(onToggleTerminal
        ? [
            {
              id: "act:toggle-terminal",
              group: "Actions" as const,
              title: "Toggle terminal",
              hint: "Ctrl+`",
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
              title: "Switch terminal dock (Right / Bottom)",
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
              title: sidebarCollapsed ? "Show sidebar" : "Hide sidebar",
              hint: "⌘B",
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
              title: "Add repository",
              hint: "Local, clone, or new",
              icon: <FolderPlus size={14} />,
              run: () => onOpenAddRepo(),
            },
          ]
        : []),
      {
        id: "act:providers",
        group: "Actions",
        title: "Settings: Providers",
        hint: "Agents & auth",
        icon: <Bot size={14} />,
        run: () => openSettings("providers"),
      },
      {
        id: "act:profiles",
        group: "Actions",
        title: "Settings: Orchestrator & Presets",
        hint: "Delegation policy & presets",
        icon: <Layers size={14} />,
        run: () => openSettings("profiles"),
      },
      {
        id: "act:repos",
        group: "Actions",
        title: "Settings: Repositories",
        hint: "Indexed workspaces",
        icon: <FolderGit2 size={14} />,
        run: () => openSettings("repos"),
      },
      {
        id: "act:nodes",
        group: "Actions",
        title: "Settings: Machines",
        hint: "Connected nodes",
        icon: <Server size={14} />,
        run: () => openSettings("nodes"),
      },
      {
        id: "act:appearance",
        group: "Actions",
        title: "Settings: Appearance",
        hint: "Theme & color palette",
        icon: <Palette size={14} />,
        run: () => openSettings("appearance"),
      },
      {
        id: "act:interface",
        group: "Actions",
        title: "Settings: Interface",
        hint: "Shortcuts, diffs, app & push",
        icon: <SlidersHorizontal size={14} />,
        run: () => openSettings("interface"),
      },
      {
        id: "act:workspace",
        group: "Actions",
        title: "Settings: Workspace",
        hint: "Git worktrees, uploads & AI",
        icon: <GitBranch size={14} />,
        run: () => openSettings("workspace"),
      },
      {
        id: "act:system",
        group: "Actions",
        title: "Settings: System & Security",
        hint: "Updates, hub token & TLS",
        icon: <ShieldCheck size={14} />,
        run: () => openSettings("system"),
      },
      {
        id: "act:backup",
        group: "Actions",
        title: "Settings: Storage & Backup",
        hint: "Disk usage, compaction & snapshots",
        icon: <ArrowRightLeft size={14} />,
        run: () => openSettings("backup"),
      },
      {
        id: "act:theme-system",
        group: "Actions",
        title: "Theme: Follow system",
        hint:
          themePreference === "system"
            ? `Active (${systemTheme === "dark" ? "Dark" : "Light"})`
            : systemTheme === "dark"
              ? "Dark"
              : "Light",
        icon: <Monitor size={14} />,
        run: () => setThemePreference("system"),
      },
      {
        id: "act:theme-dark",
        group: "Actions",
        title: "Theme: Dark",
        hint: themePreference === "dark" ? "Active" : "Deep Ink",
        icon: <Moon size={14} />,
        run: () => setThemePreference("dark"),
      },
      {
        id: "act:theme-light",
        group: "Actions",
        title: "Theme: Light",
        hint: themePreference === "light" ? "Active" : "Crisp Paper",
        icon: <Sun size={14} />,
        run: () => setThemePreference("light"),
      },
      ...PALETTE_PRESET_ORDER.map((id) => {
        const preset = CURATED_PALETTE_PRESETS[id];
        const colors = preset[theme];
        return {
          id: `act:palette-${id}`,
          group: "Actions" as const,
          title: `Palette: ${preset.fullName}`,
          hint: palettePreference.id === id ? "Active" : preset.subtitle,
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
        title: "Palette: Customize colors…",
        hint:
          palettePreference.id === "custom"
            ? `Active (${Math.round(palettePreference.custom.hue)}°)`
            : "OKLCH customizer",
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

    const taskItems: PaletteItem[] = tasks.map((t) => {
      const attention = deriveTaskAttention(t);
      const attentionMeta = attention.primaryKind
        ? TASK_ATTENTION_META[attention.primaryKind]
        : null;
      const hint = attentionMeta ? attentionMeta.paletteHint : t.status.replace(/_/g, " ");
      const dotColor = attentionMeta
        ? attentionMeta.cssColorVar
        : t.status === "failed"
          ? "var(--status-failed)"
          : t.status === "active"
            ? "var(--status-active)"
            : "var(--status-closed)";
      return {
        id: `tsk:${t.id}`,
        group: "Tasks",
        title: t.title,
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
        run: () => selectTask(t.id),
      };
    });

    const q = query.trim().toLowerCase();
    const all = [...actions, ...taskItems];
    if (!q) return all;
    return all.filter(
      (item) =>
        item.title.toLowerCase().includes(q) || (item.hint?.toLowerCase().includes(q) ?? false),
    );
  }, [
    tasks,
    theme,
    themePreference,
    systemTheme,
    palettePreference,
    query,
    openNewTaskDraft,
    openSettings,
    setThemePreference,
    setPalettePreference,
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
              placeholder="Jump to a task, setting, or command..."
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
                No matching tasks or commands.
              </div>
            ) : (
              <>
                {actionsGroup.length > 0 && (
                  <>
                    <div className={styles.groupLabel}>Actions</div>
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
                    <div className={styles.groupLabel}>Tasks</div>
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
            <span>Navigate with ↑ ↓ and Enter</span>
            <span>⌘N for new task</span>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
