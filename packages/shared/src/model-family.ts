/**
 * Coarse model family used to pick an independent reviewer: models trained by the same lab tend
 * to share blind spots, so a second opinion should come from a different family.
 */

const MODEL_NAME_FAMILIES: Array<[RegExp, string]> = [
  [/claude|opus|sonnet|haiku|fable/i, "anthropic"],
  [/gpt|codex|(^|[/:_-])o\d/i, "openai"],
  [/gemini|gemma/i, "google"],
  [/grok/i, "xai"],
  [/deepseek/i, "deepseek"],
  [/qwen|qwq/i, "qwen"],
  [/kimi|moonshot/i, "moonshot"],
  [/glm|zhipu/i, "zhipu"],
  [/mistral|codestral|devstral/i, "mistral"],
  [/llama/i, "meta"],
];

const AGENT_FAMILIES: Array<[RegExp, string]> = [
  [/^claude/i, "anthropic"],
  [/^codex/i, "openai"],
  [/^(gemini|antigravity)/i, "google"],
  [/^qwen/i, "qwen"],
  [/^kimi/i, "moonshot"],
];

/** Family of an agent/model pair; the model name wins, then the agent id, then the agent itself. */
export function modelFamilyOf(agentId: string, model: string): string {
  if (model && model !== "default") {
    for (const [pattern, family] of MODEL_NAME_FAMILIES) {
      if (pattern.test(model)) return family;
    }
  }
  for (const [pattern, family] of AGENT_FAMILIES) {
    if (pattern.test(agentId)) return family;
  }
  return agentId;
}

const FAMILY_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  moonshot: "Moonshot",
  zhipu: "Zhipu",
  mistral: "Mistral",
  meta: "Meta",
};

export function modelFamilyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family;
}
