import { useT } from "@vael/i18n/react";
import { BRAND, type RunRecord, type TaskAttentionTone, type TaskDetail } from "@vael/shared";
import { vaelApi } from "../api/client.js";
import { NEW_TASK_DRAFT_KEY } from "../lib/composer-drafts.js";
import { useViewport } from "../lib/viewport.js";
import { buildOptimisticTaskId, OPTIMISTIC_RUN_ID_PREFIX } from "../store/event-snapshots.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import shellStyles from "../styles/page-shell.module.css";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";
import { ComposerDock, StageTopBar } from "./PageShell.js";
import { VaelBrandMark } from "./ThemeControls.js";

function deriveOptimisticTitle(
  payload: ChatComposerSubmitPayload,
  t: ReturnType<typeof useT>["t"],
): string {
  const firstLine = payload.prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) {
    const cleaned = firstLine
      .replace(/^#+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned.length > 72 ? `${cleaned.slice(0, 71).trimEnd()}…` : cleaned;
    }
  }
  if (payload.attachments.length === 1 && payload.attachments[0]) {
    return t("composer.draft.attachedFileTitle", { name: payload.attachments[0].name });
  }
  if (payload.attachments.length > 1) {
    return t("composer.draft.attachedFilesTitle", { count: payload.attachments.length });
  }
  return t("composer.draft.untitledTask");
}

export function DraftTaskView({
  sidebarCollapsed = false,
  hasSidebarAlert = false,
  sidebarAlertTone = null,
  onToggleSidebar,
}: {
  sidebarCollapsed?: boolean;
  hasSidebarAlert?: boolean;
  sidebarAlertTone?: TaskAttentionTone | null;
  onToggleSidebar?: () => void;
}) {
  const { t } = useT();
  const { isCompact } = useViewport();
  const startOptimisticTask = useVaelStore((s) => s.startOptimisticTask);
  const confirmOptimisticTask = useVaelStore((s) => s.confirmOptimisticTask);
  const cancelOptimisticTask = useVaelStore((s) => s.cancelOptimisticTask);
  const draftSeedRepos = useVaelStore((s) => s.draftSeedRepos);
  const consumeDraftSeedRepos = useVaelStore((s) => s.consumeDraftSeedRepos);
  const draftSeedNodeId = useVaelStore((s) => s.draftSeedNodeId);
  const consumeDraftSeedNodeId = useVaelStore((s) => s.consumeDraftSeedNodeId);
  const draftSeedPrompt = useVaelStore((s) => s.draftSeedPrompt);
  const consumeDraftSeedPrompt = useVaelStore((s) => s.consumeDraftSeedPrompt);

  async function handleStartTask(payload: ChatComposerSubmitPayload) {
    const now = Date.now();
    const clientRequestId = `req_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const optimisticTaskId = buildOptimisticTaskId(clientRequestId);
    const optimisticRunId = `${OPTIMISTIC_RUN_ID_PREFIX}${clientRequestId}`;
    const optimisticRun: RunRecord = {
      id: optimisticRunId,
      taskId: optimisticTaskId,
      nodeId: payload.nodeId ?? "",
      parentRunId: null,
      retriedFromRunId: null,
      steeredFromRunId: null,
      profileId: payload.profileId ?? null,
      alias: payload.profileId ?? "lead",
      role: "lead",
      triggerKind: "user",
      routingSource: payload.profileId ? "user_preset" : "user_selected",
      routingReason: null,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: ".",
      prompt: payload.prompt,
      attachments: payload.attachments,
      permissionMode: payload.permissionMode,
      readOnly: Boolean(payload.readOnly),
      providerOptions: payload.providerOptions,
      providerSessionId: null,
      providerCursorBefore: null,
      supersededByRewindId: null,
      currentDispatchId: null,
      status: "queued",
      waitingForRunIds: [],
      summary: null,
      errorMessage: null,
      interruptedReason: null,
      tokenUsage: null,
      createdAt: now,
      startedAt: now,
      endedAt: null,
    };
    const optimisticTask: TaskDetail = {
      id: optimisticTaskId,
      title: deriveOptimisticTitle(payload, t),
      titleSource: "heuristic",
      titleVersion: 0,
      specMd: payload.prompt,
      status: "active",
      preferredNodeId: payload.nodeId ?? null,
      defaultAgentId: payload.agentId,
      defaultModel: payload.model,
      queuePausedReason: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      mounts: [],
      portLeases: [],
      runs: [optimisticRun],
      decisions: [],
      pendingPermissions: [],
      pendingElicitations: [],
      artifacts: [],
      rewinds: [],
      reviews: [],
      counsels: [],
      queuedMessages: [],
      totalRuns: 1,
      hasMoreRuns: false,
    };

    // Switch immediately into the task conversation (and Running sidebar bucket) at 0ms.
    startOptimisticTask(optimisticTask);

    try {
      const { task } = await vaelApi.createTask({
        prompt: payload.prompt,
        attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
        references: payload.references,
        profileId: payload.profileId,
        preferredNodeId: payload.nodeId,
        defaultAgentId: payload.agentId,
        defaultModel: payload.model,
        permissionMode: payload.permissionMode,
        readOnly: payload.readOnly,
        providerOptions: payload.providerOptions,
        initialRepos: payload.initialRepos,
        autoStart: true,
        asyncStart: true,
        cwdScope: ".",
        clientRequestId,
      });
      confirmOptimisticTask(optimisticTaskId, task);
    } catch (err) {
      // Allow ChatComposer's catch handler to restore the persisted draft first, then navigate back.
      window.setTimeout(() => {
        cancelOptimisticTask(optimisticTaskId);
      }, 0);
      throw err;
    }
  }

  const composerElement = (
    <ChatComposer
      key={NEW_TASK_DRAFT_KEY}
      draftKey={NEW_TASK_DRAFT_KEY}
      mode="draft"
      docked={isCompact}
      prefillPrompt={draftSeedPrompt}
      onPrefillConsumed={consumeDraftSeedPrompt}
      prefillRepos={draftSeedRepos}
      onPrefillReposConsumed={consumeDraftSeedRepos}
      prefillNodeId={draftSeedNodeId}
      onPrefillNodeConsumed={consumeDraftSeedNodeId}
      onSubmit={handleStartTask}
    />
  );

  if (isCompact) {
    return (
      <div className={shellStyles.stageRoot}>
        <StageTopBar
          sidebarCollapsed={sidebarCollapsed}
          hasSidebarAlert={hasSidebarAlert}
          sidebarAlertTone={sidebarAlertTone}
          onToggleSidebar={onToggleSidebar}
          leading={
            <span className={shellStyles.stageBrand}>
              <VaelBrandMark size={19} />
              <span>{BRAND.name}</span>
            </span>
          }
        />

        <div className={styles.draftCanvasCompact}>
          <div className={styles.draftHeroCompact}>
            <h1 className={styles.draftTitle}>{t("composer.draft.heroTitle")}</h1>
            <p className={styles.draftSubtitle}>{t("composer.draft.heroSubtitle")}</p>
          </div>
        </div>

        <ComposerDock>{composerElement}</ComposerDock>
      </div>
    );
  }

  return (
    <div className={shellStyles.stageRoot}>
      <StageTopBar
        sidebarCollapsed={sidebarCollapsed}
        hasSidebarAlert={hasSidebarAlert}
        sidebarAlertTone={sidebarAlertTone}
        onToggleSidebar={onToggleSidebar}
      />

      <div className={styles.draftCanvas}>
        <div className={styles.draftInner}>
          <div className={styles.draftHero}>
            <h1 className={styles.draftTitle}>{t("composer.draft.heroTitle")}</h1>
            <p className={styles.draftSubtitle}>{t("composer.draft.heroSubtitle")}</p>
          </div>

          {composerElement}
        </div>
      </div>
    </div>
  );
}
