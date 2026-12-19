import { describe, expect, it } from "vitest";
import { deriveRunRouting } from "../src/routing.js";

const base = {
  triggerKind: "user" as const,
  retriedFromRunId: null,
  profile: null,
  requestedAgentId: null,
  requestedModel: null,
  agentId: "codex-acp",
  model: "gpt-6",
};

describe("deriveRunRouting", () => {
  it("attributes top-level turns to the user", () => {
    expect(deriveRunRouting({ ...base, requestedAgentId: "codex-acp" })).toEqual({
      source: "user_selected",
      reason: "Selected codex-acp/gpt-6",
    });
    expect(deriveRunRouting(base)).toEqual({
      source: "user_selected",
      reason: "Task default codex-acp/gpt-6",
    });
    expect(deriveRunRouting({ ...base, profile: { id: "deep", name: "Deep Codex" } })).toEqual({
      source: "user_preset",
      reason: 'Preset "Deep Codex"',
    });
  });

  it("distinguishes how a Lead chose a delegated child's model", () => {
    const delegation = { ...base, triggerKind: "delegation" as const };
    expect(deriveRunRouting(delegation).source).toBe("inherited");
    expect(deriveRunRouting({ ...delegation, requestedModel: "gpt-6" }).source).toBe(
      "lead_explicit",
    );
    expect(deriveRunRouting({ ...delegation, requestedAgentId: "claude-acp" }).source).toBe(
      "lead_explicit",
    );
    expect(
      deriveRunRouting({ ...delegation, profile: { id: "review", name: "Review" } }).source,
    ).toBe("lead_preset");
  });

  it("treats wake-ups, decision resumes, and retries as continuations", () => {
    expect(deriveRunRouting({ ...base, triggerKind: "child_wakeup" }).source).toBe("resume");
    expect(deriveRunRouting({ ...base, triggerKind: "decision_resume" }).source).toBe("resume");
    expect(
      deriveRunRouting({
        ...base,
        triggerKind: "delegation",
        retriedFromRunId: "run_1",
        requestedAgentId: "codex-acp",
      }),
    ).toEqual({ source: "resume", reason: "Retry of run_1 on codex-acp/gpt-6" });
  });
});
