import { describe, expect, it } from "vitest";
import {
  extractCitedAttachmentIds,
  rewriteInlineAttachmentToken,
  tokenizePromptReferences,
} from "./prompt-tokens.js";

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

  it("tokenizes inline @att_... and @loc_... attachment references, extracts cited IDs, and rewrites staged IDs", () => {
    const prompt = "Compare @att_abc12345 with @loc_999_xyz and ignore email@att_abc12345.";
    const attachments = [
      {
        id: "att_abc12345",
        name: "titlebar-controls.png",
        kind: "image" as const,
        mimeType: "image/png",
        sizeBytes: 2300,
        workspaceRelPath: ".vael/attachments/att_abc12345-titlebar-controls.png",
      },
      {
        id: null,
        localId: "loc_999_xyz",
        name: "file-preview.module.css",
        kind: "file" as const,
        mimeType: "text/css",
        sizeBytes: 12400,
        workspaceRelPath: null,
      },
      {
        id: "att_unused99",
        name: "notes.txt",
        kind: "file" as const,
        mimeType: "text/plain",
        sizeBytes: 120,
        workspaceRelPath: null,
      },
    ];

    const segments = tokenizePromptReferences(prompt, { attachments });
    const refs = segments.filter((s) => s.kind === "attachment");
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      kind: "attachment",
      raw: "@att_abc12345",
      name: "titlebar-controls.png",
      attachmentId: "att_abc12345",
      attachmentKind: "image",
      attachmentMimeType: "image/png",
    });
    expect(refs[1]).toMatchObject({
      kind: "attachment",
      raw: "@loc_999_xyz",
      name: "file-preview.module.css",
      attachmentId: "loc_999_xyz",
      attachmentKind: "file",
    });

    const cited = extractCitedAttachmentIds(prompt, attachments);
    expect(cited.has("att_abc12345")).toBe(true);
    expect(cited.has("loc_999_xyz")).toBe(true);
    expect(cited.has("att_unused99")).toBe(false);

    const rewritten = rewriteInlineAttachmentToken(prompt, "loc_999_xyz", "att_durable77");
    expect(rewritten).toBe(
      "Compare @att_abc12345 with @att_durable77 and ignore email@att_abc12345.",
    );
  });
});
