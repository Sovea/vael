import { BRAND } from "@vael/shared";
import {
  ArrowLeft,
  Bell,
  Columns2,
  FolderPlus,
  KeyRound,
  Moon,
  PanelLeftClose,
  Rows2,
  Search,
  Server,
  Sparkles,
  Sun,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/ui-kit.module.css";
import {
  AlertDialog,
  Button,
  Input,
  OptionCardGroup,
  SegmentedControl,
  Select,
  Switch,
  SwitchRow,
  Textarea,
  Tooltip,
  toast,
} from "../ui/index.js";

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
  const [proxyEnabled, setProxyEnabled] = useState(true);
  const [fetchRemote, setFetchRemote] = useState(false);
  const [sampleInput, setSampleInput] = useState("vael/design-system");
  const [sampleNotes, setSampleNotes] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const handleConfirmDemo = () => {
    setConfirmBusy(true);
    window.setTimeout(() => {
      setConfirmBusy(false);
      setConfirmOpen(false);
      toast.info("Workspace archived", "Demo task was cleanly removed.");
    }, 650);
  };

  const handlePromiseToast = () => {
    const fakeSync = new Promise<string>((resolve) => {
      window.setTimeout(() => resolve("origin/main"), 1100);
    });
    void toast.promise(fakeSync, {
      loading: "Fetching latest refs…",
      success: (branch) => `Synced ${branch}`,
      error: "Sync failed",
    });
  };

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
            <Button onClick={onExit}>
              <ArrowLeft size={14} /> Back to {BRAND.name}
            </Button>
          </div>
        </header>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Button &amp; Input (Calm Neutral Focus Ring)</h2>
          <div className={styles.surface}>
            <div className={styles.row}>
              <Button variant="primary">Primary Action</Button>
              <Button variant="default">Default</Button>
              <Button variant="ghost">Ghost</Button>
              <Button variant="success">Approve</Button>
              <Button variant="danger">Delete</Button>
              <Button size="sm">Small</Button>
              <Button loading>Saving…</Button>
              <Button disabled>Disabled</Button>
            </div>
            <div className={styles.grid2}>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>Monospace Input with Prefix</span>
                <Input
                  mono
                  prefix={<KeyRound size={13} />}
                  value={sampleInput}
                  onChange={(e) => setSampleInput(e.target.value)}
                  placeholder="Enter branch or token…"
                />
              </div>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>Invalid State Input</span>
                <Input
                  invalid
                  defaultValue="http://bad proxy url"
                  placeholder="http://127.0.0.1:7890"
                />
              </div>
            </div>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>Textarea</span>
              <Textarea
                value={sampleNotes}
                onChange={(e) => setSampleNotes(e.target.value)}
                placeholder="Focus this field to inspect the calm neutral focus ring on Windows and macOS…"
              />
            </div>
          </div>
        </section>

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
          <h2 className={styles.sectionTitle}>Switch (Base UI Switch + Motion Spring Thumb)</h2>
          <div className={styles.surface}>
            <SwitchRow
              id="ui-kit-proxy-switch"
              label="Apply proxy to ACP agent processes"
              description="Route npx/uvx downloads and coding-agent network traffic through the configured machine proxy."
              checked={proxyEnabled}
              onCheckedChange={setProxyEnabled}
            />
            <div className={styles.row}>
              <Switch
                size="sm"
                ariaLabel="Fetch latest on mount"
                checked={fetchRemote}
                onCheckedChange={setFetchRemote}
              />
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                Compact <code className="mono">size="sm"</code> switch ({fetchRemote ? "On" : "Off"}
                )
              </span>
              <Switch
                size="md"
                ariaLabel="Disabled switch"
                checked={true}
                disabled
                onCheckedChange={() => {}}
              />
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Disabled</span>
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
          <h2 className={styles.sectionTitle}>
            Toast Stack &amp; AlertDialog (Base UI Toast + Destructive Confirmation)
          </h2>
          <div className={styles.surface}>
            <div className={styles.row}>
              <Button onClick={() => toast.success("Task link copied")}>
                <Bell size={13} /> Success toast
              </Button>
              <Button onClick={() => toast.info("Task archived", "PC PWA titlebar polish")}>
                Info toast
              </Button>
              <Button
                onClick={() =>
                  toast.warning("Worktree has uncommitted changes", "Review before archiving.")
                }
              >
                Warning toast
              </Button>
              <Button
                onClick={() =>
                  toast.error("Machine offline", "Reconnect node_local to run this task.")
                }
              >
                Error toast
              </Button>
              <Button onClick={handlePromiseToast}>Promise toast</Button>
              <Button variant="danger" onClick={() => setConfirmOpen(true)}>
                <Trash2 size={13} /> Open AlertDialog
              </Button>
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

      <AlertDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Delete demo task permanently?"
        description="This demonstrates Base UI AlertDialog: clicking the backdrop will not accidentally dismiss a destructive confirmation."
        tone="danger"
        confirmLabel="Delete permanently"
        busy={confirmBusy}
        busyLabel="Deleting…"
        onConfirm={handleConfirmDemo}
      />
    </div>
  );
}
