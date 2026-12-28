import type { ForkTaskMountStrategy, TaskForkSummaryResult } from "@vael/shared";
import { GitFork, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import {
  Button,
  Dialog,
  Input,
  SegmentedControl,
  SwitchRow,
  Textarea,
  toast,
} from "../ui/index.js";

export interface ForkTaskDialogProps {
  taskId: string;
  taskTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ForkTaskDialog({ taskId, taskTitle, open, onOpenChange }: ForkTaskDialogProps) {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<TaskForkSummaryResult | null>(null);

  const [title, setTitle] = useState("");
  const [summaryMd, setSummaryMd] = useState("");
  const [mountStrategy, setMountStrategy] = useState<ForkTaskMountStrategy>("fresh_branch");
  const [archiveSource, setArchiveSource] = useState(false);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { summary } = await vaelApi.previewTaskForkSummary(taskId);
      setPreview(summary);
      setTitle(summary.suggestedTitle);
      setSummaryMd(summary.summaryMd);
      setMountStrategy(summary.mountedRepos.length > 0 ? "fresh_branch" : "none");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to summarize conversation.");
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setTitle(`${taskTitle} (cont.)`);
    setSummaryMd("");
    setArchiveSource(false);
    void loadPreview();
  }, [open, taskTitle, loadPreview]);

  async function handleConfirmFork() {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("Please enter a title for the new task.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await vaelApi.forkTask(taskId, {
        title: trimmedTitle,
        summaryMd: summaryMd.trim(),
        mountStrategy,
        archiveSource,
      });
      await refreshTasks();
      onOpenChange(false);
      selectTask(res.task.id);
      if (res.skippedRepos.length > 0) {
        toast.info(`Created "${res.task.title}" (${res.skippedRepos.length} repo mount skipped).`);
      } else {
        toast.success(`Continued in new task "${res.task.title}".`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create forked task.");
    } finally {
      setSubmitting(false);
    }
  }

  const hasMountedRepos = (preview?.mountedRepos.length ?? 0) > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
      title="Summarize & continue in new task"
      description="Distill this thread into a clean handoff brief so the next agent session starts fast with a fresh context window."
      maxWidth={640}
      footer={
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            width: "100%",
            gap: 10,
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || submitting}
            onClick={() => void loadPreview()}
          >
            <RefreshCw size={13} />
            <span>Regenerate summary</span>
          </Button>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={submitting}
              disabled={loading || !title.trim()}
              onClick={() => void handleConfirmFork()}
            >
              <GitFork size={13} />
              <span>Create forked task</span>
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {error && (
          <div
            role="alert"
            style={{
              padding: "8px 10px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--status-failed)",
              color: "var(--status-failed)",
              fontSize: 12.5,
            }}
          >
            {error}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
            New task title
          </span>
          <Input
            value={title}
            disabled={loading || submitting}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Concise continuation title"
          />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              Distilled handoff brief (editable)
            </span>
            {preview && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11,
                  color: "var(--text-muted)",
                }}
              >
                <Sparkles size={11} />
                {preview.usedUtilityModel
                  ? `Summarized ${preview.sourceRunCount} turn(s) via utility model`
                  : `Structured handoff from ${preview.sourceRunCount} turn(s)`}
              </span>
            )}
          </div>
          <Textarea
            rows={10}
            value={loading ? "Distilling conversation context..." : summaryMd}
            disabled={loading || submitting}
            onChange={(e) => setSummaryMd(e.target.value)}
            placeholder="Key decisions, completed changes, relevant files, and next steps..."
          />
        </div>

        {hasMountedRepos && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              Mounted repositories ({preview?.mountedRepos.map((r) => r.repoSlug).join(", ")})
            </span>
            <SegmentedControl
              value={mountStrategy}
              onChange={(val) => setMountStrategy(val as ForkTaskMountStrategy)}
              options={[
                { value: "fresh_branch", label: "Fresh branch" },
                { value: "reuse_branch", label: "Continue from current branch" },
                { value: "none", label: "No repos" },
              ]}
            />
          </div>
        )}

        <SwitchRow
          label="Archive original task"
          description="Close the current long task and clean up its temporary worktrees after creating the forked task."
          checked={archiveSource}
          disabled={loading || submitting}
          onCheckedChange={setArchiveSource}
        />
      </div>
    </Dialog>
  );
}
