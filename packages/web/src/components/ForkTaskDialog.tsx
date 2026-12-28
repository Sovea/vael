import { useT } from "@vael/i18n/react";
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
  const { t } = useT();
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
      setError(err instanceof Error ? err.message : t("tasks.fork.errorSummarize"));
    } finally {
      setLoading(false);
    }
  }, [taskId, t]);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setTitle(t("tasks.fork.contSuffix", { title: taskTitle }));
    setSummaryMd("");
    setArchiveSource(false);
    void loadPreview();
  }, [open, taskTitle, loadPreview, t]);

  async function handleConfirmFork() {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError(t("tasks.fork.errorEmptyTitle"));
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
          t("tasks.fork.toastWithSkipped", {
            title: res.task.title,
            count: res.skippedRepos.length,
          }),
        );
      } else {
        toast.success(t("tasks.fork.toastSuccess", { title: res.task.title }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tasks.fork.errorCreate"));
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
      title={t("tasks.fork.title")}
      description={t("tasks.fork.desc")}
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
            <span>{t("tasks.fork.regenerate")}</span>
          </Button>
          <div className={styles.footerRight}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("common.actions.cancel")}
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
              <span>{t("tasks.fork.confirm")}</span>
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
          <span className={styles.label}>{t("tasks.fork.titleLabel")}</span>
          <Input
            value={title}
            disabled={loading || submitting}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("tasks.fork.titlePlaceholder")}
          />
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHead}>
            <span className={styles.label}>{t("tasks.fork.briefLabel")}</span>
            {preview && (
              <span className={styles.meta}>
                <Sparkles size={11} />
                {preview.usedUtilityModel
                  ? t("tasks.fork.distilledFrom", { count: preview.sourceRunCount })
                  : t("tasks.fork.structuredFrom", { count: preview.sourceRunCount })}
              </span>
            )}
          </div>
          {loading ? (
            <div
              className={styles.skeletonBox}
              role="status"
              aria-busy="true"
              aria-label={t("tasks.fork.skeletonAria")}
            >
              <div className={styles.skeletonLine} style={{ width: "42%" }} />
              <div className={styles.skeletonLine} style={{ width: "92%" }} />
              <div className={styles.skeletonLine} style={{ width: "86%" }} />
              <div className={styles.skeletonLine} style={{ width: "64%" }} />
              <div className={styles.skeletonLine} style={{ width: "78%" }} />
              <span className={styles.skeletonCaption}>{t("tasks.fork.skeletonCaption")}</span>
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
              placeholder={t("tasks.fork.briefPlaceholder")}
            />
          )}
        </div>

        {hasMountedRepos && (
          <div className={styles.field}>
            <span className={styles.label}>
              {t("tasks.fork.reposLabel", {
                repos: preview?.mountedRepos.map((r) => r.repoSlug).join(", ") ?? "",
              })}
            </span>
            <SegmentedControl
              value={mountStrategy}
              onChange={(val) => setMountStrategy(val as ForkTaskMountStrategy)}
              options={[
                { value: "fresh_branch", label: t("tasks.fork.branchStrategy.fresh") },
                { value: "reuse_branch", label: t("tasks.fork.branchStrategy.reuse") },
                { value: "none", label: t("tasks.fork.branchStrategy.none") },
              ]}
            />
          </div>
        )}

        <SwitchRow
          label={t("tasks.fork.archiveOriginalLabel")}
          description={t("tasks.fork.archiveOriginalDesc")}
          checked={archiveSource}
          disabled={loading || submitting}
          onCheckedChange={setArchiveSource}
        />
      </form>
    </Dialog>
  );
}
