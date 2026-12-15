import { describe, expect, it } from "vitest";
import { tokenizePromptReferences } from "./prompt-tokens.js";

describe("prompt reference tokenization for cross-task mentions", () => {
  it("tokenizes @tsk_YYYYMMDD_xxxxxxxx mentions with task title from catalog and falls back to ID", () => {
    const segments = tokenizePromptReferences(
      "Compare against @tsk_20261215_ab12cd34 and @tsk_20261215_ff001122 please.",
      {
        mountedRepos: [],
        repos: [],
        repoStacks: [],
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
});
