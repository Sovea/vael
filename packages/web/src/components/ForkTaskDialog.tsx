import type { ForkTaskMountStrategy, TaskForkSummaryResult } from "@vael/shared";
import { GitFork, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/fork-task-dialog.module.css";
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
      setError(err instanceof Error ? err.message : "Could not summarize this conversation.");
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
      setError("Enter a title for the new task.");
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
        toast.info(
          `Continued in "${res.task.title}" (${res.skippedRepos.length} repository mount skipped)`,
        );
      } else {
        toast.success(`Continued in "${res.task.title}"`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the new task.");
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
      title="Continue in new task"
      description="Carry forward a concise handoff brief into a fresh thread with a clean context window."
      maxWidth={640}
      footer={
        <div className={styles.footer}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || submitting}
            onClick={() => void loadPreview()}
          >
            <RefreshCw size={13} />
            <span>Regenerate brief</span>
          </Button>
          <div className={styles.footerRight}>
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
              type="submit"
              form="vael-fork-task-form"
              variant="primary"
              size="sm"
              loading={submitting}
              disabled={loading || !title.trim()}
            >
              <GitFork size={13} />
              <span>Continue in new task</span>
            </Button>
          </div>
        </div>
      }
    >
      <form
        id="vael-fork-task-form"
        className={styles.body}
        onSubmit={(e) => {
          e.preventDefault();
          if (!loading && !submitting && title.trim()) {
            void handleConfirmFork();
          }
        }}
      >
        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}

        <div className={styles.field}>
          <span className={styles.label}>Title</span>
          <Input
            value={title}
            disabled={loading || submitting}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Concise title for the new task"
          />
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHead}>
            <span className={styles.label}>Handoff brief</span>
            {preview && (
              <span className={styles.meta}>
                <Sparkles size={11} />
                {preview.usedUtilityModel
                  ? `Distilled from ${preview.sourceRunCount} turn${preview.sourceRunCount === 1 ? "" : "s"}`
                  : `Structured from ${preview.sourceRunCount} turn${preview.sourceRunCount === 1 ? "" : "s"}`}
              </span>
            )}
          </div>
          {loading ? (
            <div
              className={styles.skeletonBox}
              role="status"
              aria-busy="true"
              aria-label="Summarizing thread"
            >
              <div className={styles.skeletonLine} style={{ width: "42%" }} />
              <div className={styles.skeletonLine} style={{ width: "92%" }} />
              <div className={styles.skeletonLine} style={{ width: "86%" }} />
              <div className={styles.skeletonLine} style={{ width: "64%" }} />
              <div className={styles.skeletonLine} style={{ width: "78%" }} />
              <span className={styles.skeletonCaption}>
                Summarizing decisions, changes, and next steps…
              </span>
            </div>
          ) : (
            <Textarea
              rows={10}
              value={summaryMd}
              disabled={submitting}
              onChange={(e) => setSummaryMd(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !submitting && title.trim()) {
                  e.preventDefault();
                  void handleConfirmFork();
                }
              }}
              placeholder="Goal, completed work, key files, and next steps…"
            />
          )}
        </div>

        {hasMountedRepos && (
          <div className={styles.field}>
            <span className={styles.label}>
              Repositories ({preview?.mountedRepos.map((r) => r.repoSlug).join(", ")})
            </span>
            <SegmentedControl
              value={mountStrategy}
              onChange={(val) => setMountStrategy(val as ForkTaskMountStrategy)}
              options={[
                { value: "fresh_branch", label: "Fresh branch" },
                { value: "reuse_branch", label: "Continue current branch" },
                { value: "none", label: "None" },
              ]}
            />
          </div>
        )}

        <SwitchRow
          label="Archive original task"
          description="Close the current thread and release its worktrees once the new task is ready."
          checked={archiveSource}
          disabled={loading || submitting}
          onCheckedChange={setArchiveSource}
        />
      </form>
    </Dialog>
  );
}
