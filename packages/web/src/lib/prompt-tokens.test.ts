import { describe, expect, it } from "vitest";
import {
  buildPromptReferenceInputs,
  extractCitedAttachmentIds,
  extractCitedAttachmentIdsFromReferences,
  isValidReferenceLeftBoundary,
  isValidReferenceRightBoundary,
  rewriteInlineAttachmentToken,
  serializePromptParts,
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

  it("tokenizes @machine mentions as delegation references only when multiple devices exist", () => {
    const nodeA = { id: "node_local", name: "devbox-01", os: "linux", arch: "arm64" };
    const nodeB = { id: "node_remote", name: "gpu-4090", os: "linux", arch: "x64" };

    const single = tokenizePromptReferences("Run benchmarks on @gpu-4090 please.", {
      nodes: [nodeB as never],
    });
    expect(single.filter((s) => s.kind !== "text")).toHaveLength(0);

    const multi = tokenizePromptReferences("Run benchmarks on @gpu-4090 please.", {
      nodes: [nodeA as never, nodeB as never],
    });
    const refs = multi.filter((s) => s.kind !== "text");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      kind: "machine",
      raw: "@gpu-4090",
      sigil: "@",
      name: "gpu-4090",
      nodeId: "node_remote",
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

  it("supports CJK and punctuation left boundaries while rejecting npm scoped packages like @vael/shared", () => {
    const repoCatalog = {
      repos: [
        {
          id: "repo_1",
          slug: "vael",
          name: "Vael",
          remoteUrl: "",
          defaultBranch: "main",
          stack: [],
          summary: "Orchestrator",
          envCopyPatterns: [],
          createdAt: 1,
          updatedAt: 1,
          locations: [],
        },
      ],
      globalSkills: [
        {
          name: "frontend-design",
          description: "UI design",
          rootLabel: "global",
          skillFilePath: "/skills/frontend-design/SKILL.md",
          source: "global" as const,
        },
      ],
    };

    const segments = tokenizePromptReferences(
      "帮我看下@vael，参考一下（$frontend-design）和 @vael/shared 与 user@vael 及 100$frontend-design",
      repoCatalog,
    );
    const refs = segments.filter((s) => s.kind !== "text");
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ kind: "repo", raw: "@vael", name: "vael" });
    expect(refs[1]).toMatchObject({
      kind: "skill",
      raw: "$frontend-design",
      name: "frontend-design",
    });

    expect(isValidReferenceLeftBoundary("@", "下")).toBe(true);
    expect(isValidReferenceLeftBoundary("@", "，")).toBe(true);
    expect(isValidReferenceLeftBoundary("@", "a")).toBe(false);
    expect(isValidReferenceLeftBoundary("$", "用")).toBe(true);
    expect(isValidReferenceLeftBoundary("$", "9")).toBe(false);
    expect(isValidReferenceRightBoundary("@", "/")).toBe(false);
    expect(isValidReferenceRightBoundary("@", "的")).toBe(true);
    expect(isValidReferenceRightBoundary("@", ".")).toBe(true);
  });

  it("serializes adjacent text and reference parts with minimal boundary spaces for lossless round-tripping", () => {
    // Chinese prose directly before/after chips needs no extra space
    expect(
      serializePromptParts([
        { kind: "text", text: "看下" },
        { kind: "reference", sigil: "@", raw: "@att_123" },
        { kind: "text", text: "的报错" },
      ]),
    ).toBe("看下@att_123的报错");

    // ASCII identifier/pinyin directly before `@` gets a single separating space so tokenizers keep recognizing it
    expect(
      serializePromptParts([
        { kind: "text", text: "check" },
        { kind: "reference", sigil: "@", raw: "@att_123" },
        { kind: "text", text: " " },
      ]),
    ).toBe("check @att_123 ");

    // Already separated text does not double-space
    expect(
      serializePromptParts([
        { kind: "text", text: "check " },
        { kind: "reference", sigil: "@", raw: "@att_123" },
        { kind: "text", text: " next" },
      ]),
    ).toBe("check @att_123 next");

    // Right boundary against `/` or word char gets separated, and consecutive chips get a space
    expect(
      serializePromptParts([
        { kind: "reference", sigil: "@", raw: "@vael" },
        { kind: "text", text: "/shared" },
      ]),
    ).toBe("@vael /shared");
    expect(
      serializePromptParts([
        { kind: "reference", sigil: "@", raw: "@att_1" },
        { kind: "reference", sigil: "@", raw: "@att_2" },
      ]),
    ).toBe("@att_1 @att_2");
  });

  it("extracts cited attachment IDs directly from AST inline references regardless of surrounding text", () => {
    const cited = extractCitedAttachmentIdsFromReferences(
      [
        { kind: "attachment", raw: "@loc_1" },
        { kind: "repo", raw: "@vael" },
      ],
      [
        { id: "att_abc", localId: "loc_1" },
        { id: "att_other", localId: "loc_2" },
      ],
    );
    expect(cited.has("loc_1")).toBe(true);
    expect(cited.has("att_abc")).toBe(true);
    expect(cited.has("loc_2")).toBe(false);
  });

  it("ignores @machine and $skill tokens inside inline code and fenced code blocks", () => {
    const nodeA = { id: "node_local", name: "dev", os: "linux", arch: "arm64" };
    const nodeB = { id: "node_remote", name: "test", os: "darwin", arch: "arm64" };
    const prompt = [
      "Check `@test` and `$frontend-design` in docs:",
      "```ts",
      "@test",
      "const skill = '$frontend-design';",
      "```",
      "Then delegate to @test.",
    ].join("\n");

    const segments = tokenizePromptReferences(prompt, {
      nodes: [nodeA as never, nodeB as never],
      globalSkills: [
        {
          name: "frontend-design",
          description: "UI design",
          rootLabel: "global",
          skillFilePath: "/skills/frontend-design/SKILL.md",
          source: "global" as const,
        },
      ],
    });
    const refs = segments.filter((s) => s.kind !== "text");
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ kind: "machine", raw: "@test", nodeId: "node_remote" });
  });

  it("builds deduplicated structured PromptReferenceInput entries from explicit composer AST chips", () => {
    const inputs = buildPromptReferenceInputs([
      {
        kind: "machine",
        raw: "@小明的 MacBook",
        sigil: "@",
        name: "小明的 MacBook",
        entityId: "node_mac",
      },
      {
        kind: "machine",
        raw: "@小明的 MacBook",
        sigil: "@",
        name: "小明的 MacBook",
        entityId: "node_mac",
      },
      { kind: "preset", raw: "@reviewer", sigil: "@", name: "Reviewer", entityId: "reviewer" },
      {
        kind: "skill",
        raw: "$frontend-design",
        sigil: "$",
        name: "frontend-design",
        entityId: "frontend-design",
      },
      {
        kind: "task",
        raw: "@tsk_20261229_abc12345",
        sigil: "@",
        name: "Prior task",
        entityId: "tsk_20261229_abc12345",
      },
      { kind: "repo", raw: "@vael", sigil: "@", name: "vael" },
    ]);
    expect(inputs).toEqual([
      { kind: "machine", nodeId: "node_mac" },
      { kind: "preset", profileId: "reviewer" },
      { kind: "skill", name: "frontend-design" },
      { kind: "task", taskId: "tsk_20261229_abc12345" },
    ]);
  });
});
