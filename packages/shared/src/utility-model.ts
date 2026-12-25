import type { AgentConfigOption, OrchestratorReadyAgent, UtilityModelConfig } from "./domain.js";

export interface SelectedUtilityModel {
  nodeId: string;
  agentId: string;
  model: string;
  configOptions: AgentConfigOption[];
}

const ULTRA_FAST_MODEL_RE =
  /(?:flash[-_]?lite|nano|haiku|instant|4o[-_]?mini|5[-_]?nano|4\.1[-_]?nano)/i;
const FAST_MODEL_RE = /(?:flash|mini|lite|small|fast|air|turbo|light)/i;
const HEAVY_MODEL_RE =
  /(?:opus|max|codex|ultra|thinking|(^|[/:_-])o[134]($|[/:_-])|(^|[/:_-])r1($|[/:_-]))/i;

const REASONING_OPTION_RE = /(?:thought|think|reason|effort)/i;
const LOWEST_REASONING_ORDER = [
  "off",
  "none",
  "disabled",
  "0",
  "minimal",
  "min",
  "lowest",
  "low",
  "fast",
  "light",
  "brief",
  "small",
  "basic",
] as const;

/**
 * Coarse speed tier for selecting a lightweight utility model (lower is faster/cheaper).
 * 0 = ultra-fast (flash-lite/haiku/nano), 1 = fast (flash/mini/lite), 2 = balanced/default, 3 = heavy.
 */
export function utilityModelSpeedTier(model: string): number {
  const normalized = model.trim().toLowerCase();
  if (!normalized || normalized === "default") return 2;
  if (ULTRA_FAST_MODEL_RE.test(normalized)) return 0;
  if (FAST_MODEL_RE.test(normalized)) return 1;
  if (HEAVY_MODEL_RE.test(normalized)) return 3;
  return 2;
}

function isAgentUsableForUtility(agent: OrchestratorReadyAgent): boolean {
  return agent.status === null || agent.status === "ready";
}

function candidateModelsForAgent(agent: OrchestratorReadyAgent): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (m: string | null | undefined) => {
    const trimmed = m?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const m of agent.models) add(m);
  add(agent.defaultModel);
  if (out.length === 0) out.push("default");
  return out;
}

/**
 * Selects the best ready (nodeId, agentId, model) candidate for lightweight background utility
 * inference across all online nodes.
 */
export function selectUtilityModelCandidate(
  readyAgents: readonly OrchestratorReadyAgent[],
  config: UtilityModelConfig,
  preferredNodeId?: string | null,
): SelectedUtilityModel | null {
  if (config.mode === "off") return null;

  const usable = readyAgents.filter(isAgentUsableForUtility);
  if (usable.length === 0) return null;

  if (config.mode === "custom") {
    const targetAgentId = config.agentId?.trim();
    if (!targetAgentId) return null;
    const matches = usable.filter((a) => {
      if (a.agentId !== targetAgentId) return false;
      if (config.nodeId && a.nodeId !== config.nodeId) return false;
      return true;
    });
    if (matches.length === 0) return null;
    const chosen =
      (preferredNodeId ? matches.find((a) => a.nodeId === preferredNodeId) : undefined) ??
      matches[0];
    if (!chosen) return null;
    const model = config.model?.trim() || chosen.defaultModel?.trim() || "default";
    return {
      nodeId: chosen.nodeId,
      agentId: chosen.agentId,
      model,
      configOptions: chosen.configOptions,
    };
  }

  // mode === "auto": rank all ready (agent, model) pairs across online nodes
  let best: { candidate: SelectedUtilityModel; score: number; sortKey: string } | null = null;
  for (const agent of usable) {
    const models = candidateModelsForAgent(agent);
    const sameNodeBonus = preferredNodeId && agent.nodeId === preferredNodeId ? 0 : 1;
    for (const model of models) {
      // Avoid picking generic "default" when the same agent advertises a concrete fast model.
      const tier = utilityModelSpeedTier(model);
      const isDefaultModel = model === (agent.defaultModel ?? "default") ? 0 : 1;
      const isGenericDefault = model === "default" ? 1 : 0;
      const score = tier * 100 + sameNodeBonus * 10 + isGenericDefault * 4 + isDefaultModel;
      const sortKey = `${agent.nodeId}\0${agent.agentId}\0${model}`;
      if (!best || score < best.score || (score === best.score && sortKey < best.sortKey)) {
        best = {
          candidate: {
            nodeId: agent.nodeId,
            agentId: agent.agentId,
            model,
            configOptions: agent.configOptions,
          },
          score,
          sortKey,
        };
      }
    }
  }

  return best?.candidate ?? null;
}

/**
 * Picks the lowest available thinking/reasoning effort values from an agent's discovered ACP
 * `configOptions` so utility completions stay fast and do not burn extended reasoning tokens.
 */
export function pickLowestReasoningOptions(
  configOptions: readonly AgentConfigOption[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const opt of configOptions) {
    const key = `${opt.category ?? ""} ${opt.id} ${opt.name}`.toLowerCase();
    if (!REASONING_OPTION_RE.test(key)) continue;
    if (opt.options.length === 0) continue;

    let bestChoice: string | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const choice of opt.options) {
      const valueLower = choice.value.trim().toLowerCase();
      const nameLower = choice.name.trim().toLowerCase();
      for (let rank = 0; rank < LOWEST_REASONING_ORDER.length; rank += 1) {
        const keyword = LOWEST_REASONING_ORDER[rank];
        if (!keyword) continue;
        if (
          valueLower === keyword ||
          nameLower === keyword ||
          valueLower.startsWith(`${keyword}_`) ||
          valueLower.startsWith(`${keyword}-`) ||
          valueLower.endsWith(`_${keyword}`) ||
          valueLower.endsWith(`-${keyword}`)
        ) {
          if (rank < bestRank) {
            bestRank = rank;
            bestChoice = choice.value;
          }
          break;
        }
      }
    }

    if (bestChoice) {
      result[opt.id] = bestChoice;
    }
  }
  return result;
}
