import { BOT_LEAD_SETUP, type BotPolicy } from "@vael/shared";
import { useState } from "react";
import { useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";

export function AccessSummary({
  policy,
  defaultLeadAgentId,
}: {
  policy: BotPolicy;
  defaultLeadAgentId?: string;
}) {
  const profiles = useVaelStore((s) => s.profiles);
  const savedLead = useVaelStore((s) => s.settings.defaultLeadAgentId);
  const lead = defaultLeadAgentId ?? savedLead.trim();
  const nodes = useVaelStore((s) => s.nodes);
  const repos = useVaelStore((s) => s.repos);
  const preset = profiles.find((p) => p.id === policy.profileId);
  const machine = nodes.find((n) => n.id === policy.nodeId);
  const mounted = policy.initialRepos.map((id) => repos.find((repo) => repo.id === id)?.slug ?? id);

  return (
    <>
      <dl className={styles.facts}>
        <dt>Agent</dt>
        <dd>
          {preset?.name ?? policy.profileId ?? (lead ? `${lead} (default)` : "Not configured")}
        </dd>
        <dt>Machine</dt>
        <dd>{machine?.name ?? policy.nodeId ?? "Automatic"}</dd>
        <dt>Repositories</dt>
        <dd>{mounted.join(", ") || "None"}</dd>
        <dt>File access</dt>
        <dd>{policy.readOnly ? "Read-only" : "Ask before edits"}</dd>
      </dl>
      {!policy.profileId && !lead && (
        <p className={styles.warning} role="status">
          New tasks cannot start. {BOT_LEAD_SETUP}
        </p>
      )}
    </>
  );
}

export function AccessEditor({
  policy,
  managed,
  busy,
  onSave,
}: {
  policy: BotPolicy;
  managed: boolean;
  busy: boolean;
  onSave: (policy: BotPolicy) => void;
}) {
  const [draft, setDraft] = useState(policy);
  const profiles = useVaelStore((s) => s.profiles);
  const nodes = useVaelStore((s) => s.nodes);
  const repos = useVaelStore((s) => s.repos);
  const selected = draft.initialRepos;
  const unknown = selected.filter((id) => !repos.some((repo) => repo.id === id));
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft);
      }}
    >
      <p>
        All paired chats share this access. Tasks and approvals stay separate.
        {managed && " Start a new task with /new to use updated mounts."}
      </p>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>Machine</span>
        <select
          className={ui.select}
          value={draft.nodeId ?? ""}
          onChange={(e) => setDraft({ ...draft, nodeId: e.target.value || undefined })}
        >
          <option value="">Automatic</option>
          {draft.nodeId && !nodes.some((n) => n.id === draft.nodeId) && (
            <option value={draft.nodeId}>{draft.nodeId} (unavailable)</option>
          )}
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} ({n.status})
            </option>
          ))}
        </select>
      </label>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>Agent preset</span>
        <select
          className={ui.select}
          value={draft.profileId ?? ""}
          onChange={(e) => setDraft({ ...draft, profileId: e.target.value || undefined })}
        >
          <option value="">Default lead</option>
          {draft.profileId && !profiles.some((p) => p.id === draft.profileId) && (
            <option value={draft.profileId}>{draft.profileId} (unavailable)</option>
          )}
          {profiles.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.enabled}>
              {p.name} ({p.agentId})
            </option>
          ))}
        </select>
      </label>
      <fieldset className={styles.repos}>
        <legend className={ui.fieldLabel}>Repositories on new tasks ({selected.length}/12)</legend>
        {repos.length + unknown.length === 0 && <p>No repositories registered.</p>}
        {[...repos, ...unknown.map((id) => ({ id, slug: `${id} (unavailable)` }))].map((repo) => {
          const mounted = selected.includes(repo.id);
          return (
            <label key={repo.id}>
              <input
                type="checkbox"
                checked={mounted}
                disabled={!mounted && selected.length >= 12}
                onChange={() =>
                  setDraft({
                    ...draft,
                    initialRepos: mounted
                      ? selected.filter((id) => id !== repo.id)
                      : [...selected, repo.id],
                  })
                }
              />
              {repo.slug}
            </label>
          );
        })}
      </fieldset>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>File access</span>
        <select
          className={ui.select}
          value={draft.readOnly ? "read" : "ask"}
          onChange={(e) => setDraft({ ...draft, readOnly: e.target.value === "read" })}
        >
          <option value="read">Read-only</option>
          <option value="ask">Ask before edits</option>
        </select>
      </label>
      {!draft.readOnly && (
        <p className={styles.warning}>
          File edits require approval. Enable this only in trusted chats.
        </p>
      )}
      <button type="submit" disabled={busy} className={`${ui.btn} ${ui.btnPrimary}`}>
        {managed ? "Save changes" : "Use these permissions"}
      </button>
    </form>
  );
}
