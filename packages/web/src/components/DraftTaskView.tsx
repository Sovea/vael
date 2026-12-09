import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";

const STARTER_HINTS = [
  "Audit cross-repo API contracts and flag breaking changes",
  "Investigate the failing CI check and prepare a minimal fix",
  "Implement a feature across frontend and SDK with tests",
];

export function DraftTaskView() {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);
  const draftSeedRepos = useVaelStore((s) => s.draftSeedRepos);
  const consumeDraftSeedRepos = useVaelStore((s) => s.consumeDraftSeedRepos);
  const [prefill, setPrefill] = useState<string | null>(null);

  async function handleStartTask(payload: ChatComposerSubmitPayload) {
    const { task } = await vaelApi.createTask({
      prompt: payload.prompt,
      profileId: payload.profileId,
      preferredNodeId: payload.nodeId,
      defaultAgentId: payload.agentId,
      defaultModel: payload.model,
      permissionMode: payload.permissionMode,
      providerOptions: payload.providerOptions,
      initialRepos: payload.initialRepos,
      autoStart: true,
      cwdScope: ".",
    });
    await refreshTasks();
    selectTask(task.id);
  }

  return (
    <div className={styles.draftCanvas}>
      <div className={styles.draftInner}>
        <div className={styles.draftHero}>
          <h1 className={styles.draftTitle}>What should we ship next?</h1>
          <p className={styles.draftSubtitle}>
            Start with plain intent. Vael provisions an isolated workspace and mounts repositories
            only when the task needs them.
          </p>
        </div>

        <ChatComposer
          mode="draft"
          prefillPrompt={prefill}
          prefillRepos={draftSeedRepos}
          onPrefillConsumed={() => setPrefill(null)}
          onPrefillReposConsumed={consumeDraftSeedRepos}
          onSubmit={handleStartTask}
        />

        <div className={styles.starterRow}>
          {STARTER_HINTS.map((hint) => (
            <button
              key={hint}
              type="button"
              className={styles.starterChip}
              onClick={() => setPrefill(hint)}
            >
              {hint}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
