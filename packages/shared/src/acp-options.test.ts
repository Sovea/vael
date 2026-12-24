import { describe, expect, it } from "vitest";
import {
  formatAcpOptionError,
  isRestrictiveAcpOptionValue,
  reconcileAcpConfigOptions,
  sanitizeStoredAcpOptions,
} from "./acp-options.js";
import type { AgentConfigOption } from "./domain.js";

const ANTIGRAVITY_OPTIONS: AgentConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    description: null,
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini Neon", description: null, group: null },
      { value: "gemini-4-carbon", name: "Gemini Carbon", description: null, group: null },
    ],
  },
  {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    description: null,
    currentValue: "high",
    options: [
      { value: "low", name: "Low", description: null, group: null },
      { value: "medium", name: "Medium", description: null, group: null },
      { value: "high", name: "High", description: null, group: null },
      { value: "xhigh", name: "Extra High", description: null, group: null },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    description: null,
    currentValue: "default",
    options: [
      { value: "default", name: "Default", description: null, group: null },
      { value: "accept-edits", name: "Accept edits", description: null, group: null },
      { value: "plan", name: "Plan", description: null, group: null },
    ],
  },
];

describe("acp-options reconciliation", () => {
  it("falls back from deprecated sticky values like 'yolo' to the next valid precedence source", () => {
    const res = reconcileAcpConfigOptions({
      availableOptions: ANTIGRAVITY_OPTIONS,
      sources: [
        { mode: "yolo", thought_level: "high" },
        { mode: "accept-edits" },
        { mode: "default" },
      ],
      includeCurrentDefaults: true,
    });

    expect(res.options).toEqual({
      mode: "accept-edits",
      thought_level: "high",
    });
    expect(res.dropped).toEqual([
      {
        configId: "mode",
        value: "yolo",
        reason: "unsupported_value",
        allowedValues: ["default", "accept-edits", "plan"],
      },
    ]);
    expect(res.rejectedRestrictive).toEqual([]);
  });

  it("strips cross-agent unknown option keys when target schema is known", () => {
    const res = reconcileAcpConfigOptions({
      availableOptions: ANTIGRAVITY_OPTIONS,
      sources: [{ mode: "default", "fast-mode": "fast", effort: "max", model: "gemini-4-neon" }],
      includeCurrentDefaults: false,
    });

    expect(res.options).toEqual({ mode: "default" });
    expect(res.dropped.map((d) => `${d.configId}:${d.reason}`)).toEqual([
      "fast-mode:unknown_option",
      "effort:unknown_option",
    ]);
  });

  it("preserves options by precedence when the target agent has not been probed yet", () => {
    const res = reconcileAcpConfigOptions({
      availableOptions: [],
      sources: [{ thought_level: "medium" }, { mode: "plan", thought_level: "high" }],
      includeCurrentDefaults: false,
    });

    expect(res.options).toEqual({
      mode: "plan",
      thought_level: "medium",
    });
    expect(res.dropped).toEqual([]);
  });

  it("flags explicit deprecated restrictive modes so callers never silently escalate permissions", () => {
    const noPlanOptions: AgentConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        currentValue: "agent-full-access",
        options: [
          { value: "workspace-write", name: "Workspace Write", description: null, group: null },
          { value: "agent-full-access", name: "Full Access", description: null, group: null },
        ],
      },
    ];

    const res = reconcileAcpConfigOptions({
      availableOptions: noPlanOptions,
      sources: [{ mode: "read-only" }, { mode: "agent-full-access" }],
      includeCurrentDefaults: false,
      enforceRestrictiveExplicit: true,
    });

    expect(res.rejectedRestrictive).toHaveLength(1);
    expect(res.rejectedRestrictive[0]?.value).toBe("read-only");
    expect(isRestrictiveAcpOptionValue("mode", "plan", "mode")).toBe(true);
    expect(isRestrictiveAcpOptionValue("mode", "yolo", "mode")).toBe(false);
  });

  it("sanitizes stored defaults without injecting unspecified keys", () => {
    const cleaned = sanitizeStoredAcpOptions(
      { mode: "yolo", "fast-mode": "fast" },
      ANTIGRAVITY_OPTIONS,
    );
    expect(cleaned.changed).toBe(true);
    expect(cleaned.options).toEqual({});
    expect(cleaned.dropped).toHaveLength(2);

    const alreadyClean = sanitizeStoredAcpOptions({ mode: "default" }, ANTIGRAVITY_OPTIONS);
    expect(alreadyClean.changed).toBe(false);
    expect(alreadyClean.options).toEqual({ mode: "default" });
  });

  it("formats actionable rejection and unconfirmed errors with value and allowed choices", () => {
    expect(
      formatAcpOptionError("rejected", "mode", "yolo", ["default", "accept-edits", "plan"]),
    ).toBe(
      "The agent rejected the requested ACP option 'mode' = 'yolo' (allowed: default, accept-edits, plan).",
    );
    expect(
      formatAcpOptionError(
        "unconfirmed",
        "mode",
        "plan",
        ["default", "plan"],
        "active value remained 'default'",
      ),
    ).toBe(
      "The agent did not confirm the requested ACP option 'mode' = 'plan' (allowed: default, plan). — active value remained 'default'",
    );
  });
});
