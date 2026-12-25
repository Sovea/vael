import { BRAND } from "@vael/shared";
import {
  ArrowLeft,
  Columns2,
  FolderPlus,
  Moon,
  PanelLeftClose,
  Rows2,
  Search,
  Server,
  Sparkles,
  Sun,
} from "lucide-react";
import { useState } from "react";
import { useVaelStore } from "../store/vael-store.js";
import ui from "../styles/ui.module.css";
import styles from "../styles/ui-kit.module.css";
import { OptionCardGroup, SegmentedControl, Select, Tooltip } from "../ui/index.js";

const SAMPLE_PROVIDERS = [
  { value: "antigravity", label: "Google Antigravity", badge: "instance-20260731" },
  { value: "claude", label: "Claude Code", badge: "local-mac" },
  { value: "codex", label: "OpenAI Codex", badge: "gpu-box" },
  {
    value: "offline",
    label: "Build Server",
    badge: "linux/arm64",
    description: "Status: offline",
    disabled: true,
  },
];

const SAMPLE_MODELS = [
  { value: "gemini-4-neon", label: "gemini-4-neon", badge: "default", mono: true },
  { value: "gemini-4-carbon", label: "gemini-4-carbon", mono: true },
  { value: "gemini-helium", label: "gemini-helium", mono: true },
  { value: "gemini-4-hydrogen", label: "gemini-4-hydrogen", mono: true },
  { value: "gemini-pro-orchestrator-neon", label: "gemini-pro-orchestrator-neon", mono: true },
  { value: "claude-opus-5-5", label: "claude-opus-5-5", mono: true },
  { value: "claude-sonnet-5-5", label: "claude-sonnet-5-5", mono: true },
  { value: "default", label: "default", mono: true },
];

export function UiKitShowcase({ onExit }: { onExit: () => void }) {
  const theme = useVaelStore((s) => s.theme);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);

  const [provider, setProvider] = useState("antigravity");
  const [model, setModel] = useState("gemini-helium");
  const [pillFilter, setPillFilter] = useState("all");
  const [mode, setMode] = useState<"auto" | "custom" | "off">("custom");
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");

  return (
    <div className={styles.page}>
      <div className={styles.inner}>
        <header className={styles.topBar}>
          <div className={styles.heading}>
            <h1 className={styles.title}>{BRAND.name} Design System Workbench</h1>
            <p className={styles.subtitle}>
              Base UI primitives + motion spring physics + Windows/macOS calibrated tokens.
            </p>
          </div>
          <div className={styles.row}>
            <SegmentedControl
              value={theme}
              options={[
                { value: "light", label: "Light", icon: <Sun size={13} /> },
                { value: "dark", label: "Dark", icon: <Moon size={13} /> },
              ]}
              onChange={(next) => setThemePreference(next)}
            />
            <button type="button" className={ui.btn} onClick={onExit}>
              <ArrowLeft size={14} /> Back to {BRAND.name}
            </button>
          </div>
        </header>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Select (Base UI Select + Searchable Sheet)</h2>
          <div className={styles.surface}>
            <div className={styles.grid2}>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>
                  Standard Select (with badges &amp; disabled)
                </span>
                <Select
                  ariaLabel="Provider"
                  prefix={<Server size={13} color="var(--text-muted)" />}
                  value={provider}
                  options={SAMPLE_PROVIDERS}
                  onChange={setProvider}
                />
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel}>Searchable Select (long monospace list)</span>
                <Select
                  ariaLabel="Model"
                  searchable
                  searchPlaceholder="Filter models…"
                  mono
                  prefix={<Sparkles size={13} color="var(--text-muted)" />}
                  value={model}
                  options={SAMPLE_MODELS}
                  onChange={setModel}
                />
              </div>
            </div>

            <div className={styles.row}>
              <span className={styles.fieldLabel}>Pill variant:</span>
              <Select
                ariaLabel="Scope filter"
                variant="pill"
                value={pillFilter}
                options={[
                  { value: "all", label: "All workspaces", badge: "12" },
                  { value: "vael", label: "vael", badge: "8", mono: true },
                  { value: "docs", label: "docs", badge: "4", mono: true },
                ]}
                onChange={setPillFilter}
              />
            </div>
          </div>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>OptionCardGroup (Quiet Elevation + Spring Check)</h2>
          <div className={styles.surface}>
            <OptionCardGroup
              ariaLabel="Utility model mode"
              value={mode}
              options={[
                {
                  value: "auto",
                  label: "Auto",
                  description:
                    "Automatically pick the fastest ready model across online machines with minimal reasoning.",
                },
                {
                  value: "custom",
                  label: "Custom",
                  description:
                    "Pin a specific ready provider and model for lightweight background summaries.",
                },
                {
                  value: "off",
                  label: "Off",
                  description:
                    "Disable background utility inference and keep prompt-derived heuristic titles.",
                },
              ]}
              onChange={setMode}
            />
          </div>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>
            SegmentedControl (Motion Shared-Element Spring Pill)
          </h2>
          <div className={styles.surface}>
            <div className={styles.row}>
              <SegmentedControl
                value={diffStyle}
                options={[
                  { value: "unified", label: "Unified", icon: <Rows2 size={13} /> },
                  { value: "split", label: "Split", icon: <Columns2 size={13} /> },
                ]}
                onChange={setDiffStyle}
              />
            </div>
          </div>
        </section>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Tooltip (Delay Group + Shortcut Keycaps)</h2>
          <div className={styles.surface}>
            <div className={styles.row}>
              <Tooltip content="Command palette" shortcut="⌘K">
                <button type="button" className={styles.iconBtn} aria-label="Command palette">
                  <Search size={14} />
                </button>
              </Tooltip>
              <Tooltip content="Hide sidebar" shortcut="⌘B">
                <button type="button" className={styles.iconBtn} aria-label="Hide sidebar">
                  <PanelLeftClose size={14} />
                </button>
              </Tooltip>
              <Tooltip content="Add repository">
                <button type="button" className={styles.iconBtn} aria-label="Add repository">
                  <FolderPlus size={14} />
                </button>
              </Tooltip>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                Hover one icon, then sweep across neighbors for 0ms instant group handoff.
              </span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
