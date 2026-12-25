import { BRAND } from "@vael/shared";
import { vaelApi } from "../api/client.js";
import { NEW_TASK_DRAFT_KEY } from "../lib/composer-drafts.js";
import { useViewport } from "../lib/viewport.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import shellStyles from "../styles/page-shell.module.css";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";
import { ComposerDock, StageTopBar } from "./PageShell.js";
import { VaelBrandMark } from "./ThemeControls.js";

export function DraftTaskView({
  sidebarCollapsed = false,
  hasSidebarAlert = false,
  onToggleSidebar,
}: {
  sidebarCollapsed?: boolean;
  hasSidebarAlert?: boolean;
  onToggleSidebar?: () => void;
}) {
  const { isCompact } = useViewport();
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const upsertTaskDetail = useVaelStore((s) => s.upsertTaskDetail);
  const selectTask = useVaelStore((s) => s.selectTask);
  const draftSeedRepos = useVaelStore((s) => s.draftSeedRepos);
  const consumeDraftSeedRepos = useVaelStore((s) => s.consumeDraftSeedRepos);
  const draftSeedNodeId = useVaelStore((s) => s.draftSeedNodeId);
  const consumeDraftSeedNodeId = useVaelStore((s) => s.consumeDraftSeedNodeId);
  const draftSeedPrompt = useVaelStore((s) => s.draftSeedPrompt);
  const consumeDraftSeedPrompt = useVaelStore((s) => s.consumeDraftSeedPrompt);

  async function handleStartTask(payload: ChatComposerSubmitPayload) {
    const { task } = await vaelApi.createTask({
      prompt: payload.prompt,
      attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
      profileId: payload.profileId,
      preferredNodeId: payload.nodeId,
      defaultAgentId: payload.agentId,
      defaultModel: payload.model,
      permissionMode: payload.permissionMode,
      readOnly: payload.readOnly,
      providerOptions: payload.providerOptions,
      initialRepos: payload.initialRepos,
      autoStart: true,
      cwdScope: ".",
    });
    upsertTaskDetail(task);
    selectTask(task.id);
    void refreshTasks();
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
            <h1 className={styles.draftTitle}>What should we ship next?</h1>
            <p className={styles.draftSubtitle}>
              Start with plain intent. {BRAND.name} provisions an isolated workspace and mounts
              repositories only when the task needs them.
            </p>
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
        onToggleSidebar={onToggleSidebar}
      />

      <div className={styles.draftCanvas}>
        <div className={styles.draftInner}>
          <div className={styles.draftHero}>
            <h1 className={styles.draftTitle}>What should we ship next?</h1>
            <p className={styles.draftSubtitle}>
              Start with plain intent. {BRAND.name} provisions an isolated workspace and mounts
              repositories only when the task needs them.
            </p>
          </div>

          {composerElement}
        </div>
      </div>
    </div>
  );
}
