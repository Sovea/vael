import { Dialog } from "@base-ui/react/dialog";
import { Switch } from "@base-ui/react/switch";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import ui from "../styles/ui.module.css";

export function DelegateDialog() {
  const open = useVaelStore((s) => s.delegateDialogOpen);
  const setOpen = useVaelStore((s) => s.setDelegateDialogOpen);
  const settings = useVaelStore((s) => s.settings);
  const agents = useVaelStore((s) => s.agents);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);
  const setNav = useVaelStore((s) => s.setNav);

  const [title, setTitle] = useState("");
  const [specMd, setSpecMd] = useState("");
  const [agentId, setAgentId] = useState("");
  const [model, setModel] = useState("");
  const [autoStart, setAutoStart] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveAgent = agentId || settings.defaultLeadAgentId || "mock";
  const effectiveModel = model || settings.defaultLeadModel || "default";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const { task } = await vaelApi.createTask({
        title: title.trim(),
        specMd: specMd.trim(),
        defaultAgentId: effectiveAgent,
        defaultModel: effectiveModel,
        autoStart,
      });
      await refreshTasks();
      selectTask(task.id);
      setNav(task.status === "needs_decision" ? "needs_decision" : "active");
      setTitle("");
      setSpecMd("");
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup className={ui.dialogPopup}>
          <Dialog.Title className={ui.dialogTitle}>Delegate New Task (Repo-less)</Dialog.Title>
          <Dialog.Description className={ui.dialogDesc}>
            Describe your goal. Vael creates an isolated Task container with a dedicated port slot;
            the Lead Agent discovers and mounts the right repositories on demand.
          </Dialog.Description>

          <form
            onSubmit={handleSubmit}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            <label className={ui.field}>
              <span className={ui.fieldLabel}>Task Title</span>
              <input
                className={ui.input}
                placeholder="e.g. Support multi-device refresh tokens across web-app and auth-sdk"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </label>

            <label className={ui.field}>
              <span className={ui.fieldLabel}>Specification & Acceptance Criteria (Markdown)</span>
              <textarea
                className={ui.textarea}
                placeholder="Constraints, edge cases, what 'done' looks like..."
                value={specMd}
                onChange={(e) => setSpecMd(e.target.value)}
              />
            </label>

            <div className={ui.grid2}>
              <label className={ui.field}>
                <span className={ui.fieldLabel}>Lead ACP Agent</span>
                <select
                  className={ui.select}
                  value={effectiveAgent}
                  onChange={(e) => setAgentId(e.target.value)}
                >
                  {agents
                    .filter((a) => a.enabled)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.id})
                      </option>
                    ))}
                </select>
              </label>

              <label className={ui.field}>
                <span className={ui.fieldLabel}>Lead Model</span>
                <input
                  className={ui.input}
                  value={effectiveModel}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="default / claude-opus-4-6 / gpt-5.3-codex"
                />
              </label>
            </div>

            <div className={ui.rowBetween}>
              <span className={ui.fieldLabel}>Auto-launch Lead Agent immediately</span>
              <Switch.Root
                className={ui.switchRoot}
                checked={autoStart}
                onCheckedChange={setAutoStart}
              >
                <Switch.Thumb className={ui.switchThumb} />
              </Switch.Root>
            </div>

            {error && <div style={{ color: "var(--status-failed)", fontSize: 12 }}>{error}</div>}

            <div className={ui.dialogActions}>
              <Dialog.Close className={ui.btn}>Cancel</Dialog.Close>
              <button
                type="submit"
                className={`${ui.btn} ${ui.btnPrimary}`}
                disabled={submitting || !title.trim()}
              >
                {submitting ? "Delegating..." : "Delegate Task"}
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
