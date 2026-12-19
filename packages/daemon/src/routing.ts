import type { RunRoutingSource, RunTriggerKind } from "@vael/shared";

export interface RunRouting {
  source: RunRoutingSource;
  reason: string;
}

function describeModel(agentId: string, model: string): string {
  return model === "default" ? agentId : `${agentId}/${model}`;
}

/**
 * Derives who chose a run's agent and model from how the run was admitted. Callers that start runs
 * for a Vael policy pass their own routing instead.
 */
export function deriveRunRouting(input: {
  triggerKind: RunTriggerKind;
  retriedFromRunId: string | null;
  profile: { id: string; name: string } | null;
  /** Agent or model named explicitly in the start request. */
  requestedAgentId: string | null;
  requestedModel: string | null;
  agentId: string;
  model: string;
}): RunRouting {
  const chosen = describeModel(input.agentId, input.model);
  if (input.triggerKind === "child_wakeup") {
    return { source: "resume", reason: `Resumed on ${chosen} after its child runs finished` };
  }
  if (input.triggerKind === "decision_resume") {
    return { source: "resume", reason: `Resumed on ${chosen} after a human decision` };
  }
  if (input.retriedFromRunId) {
    return { source: "resume", reason: `Retry of ${input.retriedFromRunId} on ${chosen}` };
  }
  if (input.triggerKind === "delegation") {
    if (input.profile) {
      return { source: "lead_preset", reason: `Lead chose preset "${input.profile.name}"` };
    }
    if (input.requestedAgentId || input.requestedModel) {
      return { source: "lead_explicit", reason: `Lead chose ${chosen}` };
    }
    return { source: "inherited", reason: `Inherited the parent's ${chosen}` };
  }
  if (input.profile) {
    return { source: "user_preset", reason: `Preset "${input.profile.name}"` };
  }
  if (input.requestedAgentId) {
    return { source: "user_selected", reason: `Selected ${chosen}` };
  }
  return { source: "user_selected", reason: `Task default ${chosen}` };
}
