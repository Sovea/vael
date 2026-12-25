import { describe, expect, it } from "vitest";
import { tokenizePromptReferences } from "./prompt-tokens.js";

describe("prompt reference tokenization for cross-task mentions", () => {
  it("tokenizes @tsk_YYYYMMDD_xxxxxxxx mentions with task title from catalog and falls back to ID", () => {
    const segments = tokenizePromptReferences(
      "Compare against @tsk_20261215_ab12cd34 and @tsk_20261215_ff001122 please.",
      {
        mountedRepos: [],
        repos: [],
        globalSkills: [],
        tasks: [
          {
            id: "tsk_20261215_ab12cd34",
            title: "OAuth refresh token redesign",
            status: "completed",
          },
        ],
      },
    );

    const refs = segments.filter((s) => s.kind !== "text");
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      kind: "task",
      raw: "@tsk_20261215_ab12cd34",
      sigil: "@",
      name: "OAuth refresh token redesign",
      taskId: "tsk_20261215_ab12cd34",
    });
    expect(refs[1]).toMatchObject({
      kind: "task",
      raw: "@tsk_20261215_ff001122",
      sigil: "@",
      name: "tsk_20261215_ff001122",
      taskId: "tsk_20261215_ff001122",
    });
  });

  it("tokenizes @preset mentions by ID or name for enabled Orchestrator presets only", () => {
    const segments = tokenizePromptReferences(
      "Ask @codex-review and @DisabledOne (not user@codex-review) to audit this.",
      {
        mountedRepos: [],
        repos: [],
        globalSkills: [],
        tasks: [],
        profiles: [
          {
            id: "codex-review",
            name: "Codex Reviewer",
            description: "Deep code review and edge-case audit",
            role: "worker",
            agentId: "codex",
            model: "gpt-5.4",
            providerOptions: {},
            permissionMode: "ask",
            readOnly: true,
            nodeTags: [],
            instructions: "",
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "disabled-one",
            name: "DisabledOne",
            description: "",
            role: "worker",
            agentId: "claude",
            model: "default",
            providerOptions: {},
            permissionMode: "auto_edits",
            readOnly: false,
            nodeTags: [],
            instructions: "",
            enabled: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    );

    const refs = segments.filter((s) => s.kind !== "text");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      kind: "preset",
      raw: "@codex-review",
      sigil: "@",
      name: "Codex Reviewer",
      presetId: "codex-review",
    });
  });
});
