import { describe, expect, it } from "vitest";
import { modelFamilyLabel, modelFamilyOf } from "./model-family.js";

describe("modelFamilyOf", () => {
  it("classifies by model name first", () => {
    expect(modelFamilyOf("codex-acp", "gpt-6.3-astra")).toBe("openai");
    expect(modelFamilyOf("antigravity-acp", "gemini-4-neon")).toBe("google");
    expect(modelFamilyOf("opencode", "anthropic/claude-opus-5")).toBe("anthropic");
    expect(modelFamilyOf("opencode", "openai/o4-mini")).toBe("openai");
    expect(modelFamilyOf("cursor", "grok-5")).toBe("xai");
  });

  it("falls back to the agent id, then to the agent itself", () => {
    expect(modelFamilyOf("claude-acp", "default")).toBe("anthropic");
    expect(modelFamilyOf("codex-acp", "default")).toBe("openai");
    expect(modelFamilyOf("gemini", "default")).toBe("google");
    expect(modelFamilyOf("antigravity-acp", "neon-custom")).toBe("google");
    expect(modelFamilyOf("opencode", "default")).toBe("opencode");
  });

  it("labels known families", () => {
    expect(modelFamilyLabel("openai")).toBe("OpenAI");
    expect(modelFamilyLabel("opencode")).toBe("opencode");
  });
});
