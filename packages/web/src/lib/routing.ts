import type { RunRoutingSource } from "@vael/shared";

/** Short tag for a run's routing source, shown next to delegated and review runs. */
export const ROUTING_SOURCE_TAGS: Record<RunRoutingSource, string> = {
  user_selected: "You chose",
  user_preset: "Your preset",
  lead_explicit: "Lead chose",
  lead_preset: "Lead's preset",
  inherited: "Lead's model",
  resume: "Resumed",
  policy_review: "Auto review",
  legacy: "Untracked",
};

/** Longer label for a routing source in orchestration statistics. */
export const ROUTING_SOURCE_LABELS: Record<RunRoutingSource, string> = {
  user_selected: "You picked the model",
  user_preset: "You picked a preset",
  lead_explicit: "Lead named a model",
  lead_preset: "Lead named a preset",
  inherited: "Lead delegated on its own model",
  resume: "Resumed or retried",
  policy_review: "Automatic review",
  legacy: "Before routing was recorded",
};
