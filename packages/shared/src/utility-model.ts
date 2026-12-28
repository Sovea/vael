import type { AgentConfigOption, OrchestratorReadyAgent, UtilityModelConfig } from "./domain.js";

export interface SelectedUtilityModel {
  nodeId: string;
  agentId: string;
  model: string;
  configOptions: AgentConfigOption[];
}

const ULTRA_FAST_MODEL_RE =
  /(?:^|[^a-z])(?:flash[-_]?lite|nano|haiku|instant|4o[-_]?mini|5[-_]?nano|4\.1[-_]?nano)(?:$|[^a-z])/i;
const FAST_MODEL_RE = /(?:^|[^a-z])(?:flash|mini|lite|small|fast|air|turbo|light)(?:$|[^a-z])/i;
const HEAVY_MODEL_RE =
  /(?:opus|max|codex|ultra|thinking|(^|[/:_-])o[134]($|[/:_-])|(^|[/:_-])r1($|[/:_-]))/i;
const FAST_DESCRIPTION_RE = /\b(?:fast|fastest|lightweight|affordable|simpler|easier|quick)\b/i;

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

function modelDescriptionMap(agent: OrchestratorReadyAgent): Map<string, string> {
  const map = new Map<string, string>();
  const modelOpt = agent.configOptions.find((o) => o.category === "model" || o.id === "model");
  if (!modelOpt) return map;
  for (const choice of modelOpt.options) {
    const desc = choice.description?.trim();
    if (desc) {
      map.set(choice.value, desc);
    }
  }
  return map;
}

function effectiveUtilitySpeedTier(model: string, description?: string): number {
  const baseTier = utilityModelSpeedTier(model);
  if (
    baseTier === 2 &&
    model !== "default" &&
    description &&
    FAST_DESCRIPTION_RE.test(description)
  ) {
    return 1;
  }
  return baseTier;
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

type CandidateRankTuple = readonly [
  providerAffinity: number,
  speedTier: number,
  sameNode: number,
  genericDefault: number,
  defaultModel: number,
];

function compareRankTuples(a: CandidateRankTuple, b: CandidateRankTuple): number {
  for (let i = 0; i < a.length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Ranks ready `(nodeId, agentId, model)` candidates for lightweight background utility inference
 * across all online nodes.
 * - In `auto` mode, returns one fastest model per usable `(nodeId, agentId)` ordered best-first so
 *   callers can cleanly fail over across providers without retrying the same stalled provider.
 * - In `custom` mode, returns matching `(nodeId, agentId)` entries (preferring `preferredNodeId`).
 */
export function rankUtilityModelCandidates(
  readyAgents: readonly OrchestratorReadyAgent[],
  config: UtilityModelConfig,
  preferredNodeId?: string | null,
  preferredAgentId?: string | null,
): SelectedUtilityModel[] {
  if (config.mode === "off") return [];

  const usable = readyAgents.filter(isAgentUsableForUtility);
  if (usable.length === 0) return [];

  if (config.mode === "custom") {
    const targetAgentId = config.agentId?.trim();
    if (!targetAgentId) return [];
    const matches = usable.filter((a) => {
      if (a.agentId !== targetAgentId) return false;
      if (config.nodeId && a.nodeId !== config.nodeId) return false;
      return true;
    });
    if (matches.length === 0) return [];
    const ordered = [...matches].sort((a, b) => {
      const aPref = preferredNodeId && a.nodeId === preferredNodeId ? 0 : 1;
      const bPref = preferredNodeId && b.nodeId === preferredNodeId ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      return a.nodeId.localeCompare(b.nodeId);
    });
    return ordered.map((chosen) => ({
      nodeId: chosen.nodeId,
      agentId: chosen.agentId,
      model: config.model?.trim() || chosen.defaultModel?.trim() || "default",
      configOptions: chosen.configOptions,
    }));
  }

  // mode === "auto": pick the single best model per usable (nodeId, agentId), then rank using
  // a strict lexicographical tuple so dimensions never cross-interfere:
  //   [providerAffinity, speedTier, sameNode, genericDefault, defaultModel]
  const perAgentBest: Array<{
    candidate: SelectedUtilityModel;
    rank: CandidateRankTuple;
    sortKey: string;
  }> = [];

  for (const agent of usable) {
    const models = candidateModelsForAgent(agent);
    const descriptions = modelDescriptionMap(agent);
    const sameNode = preferredNodeId && agent.nodeId === preferredNodeId ? 0 : 1;
    let bestForAgent: {
      candidate: SelectedUtilityModel;
      rank: CandidateRankTuple;
      sortKey: string;
    } | null = null;

    for (const model of models) {
      // Avoid picking generic "default" when the same agent advertises a concrete fast model.
      const speedTier = effectiveUtilitySpeedTier(model, descriptions.get(model));
      // When an active agent is preferred and advertises a non-heavy model (tier <= 2), keep
      // background utility inference in that provider family instead of cold-spawning another CLI.
      const providerAffinity =
        preferredAgentId && agent.agentId === preferredAgentId && speedTier <= 2 ? 0 : 1;
      const genericDefault = model === "default" ? 1 : 0;
      const defaultModel = model === (agent.defaultModel ?? "default") ? 0 : 1;
      const rank: CandidateRankTuple = [
        providerAffinity,
        speedTier,
        sameNode,
        genericDefault,
        defaultModel,
      ];
      const sortKey = `${agent.nodeId}\0${agent.agentId}\0${model}`;
      const cmp = bestForAgent ? compareRankTuples(rank, bestForAgent.rank) : -1;
      if (!bestForAgent || cmp < 0 || (cmp === 0 && sortKey < bestForAgent.sortKey)) {
        bestForAgent = {
          candidate: {
            nodeId: agent.nodeId,
            agentId: agent.agentId,
            model,
            configOptions: agent.configOptions,
          },
          rank,
          sortKey,
        };
      }
    }

    if (bestForAgent) {
      perAgentBest.push(bestForAgent);
    }
  }

  perAgentBest.sort((a, b) => {
    const cmp = compareRankTuples(a.rank, b.rank);
    if (cmp !== 0) return cmp;
    return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
  });

  return perAgentBest.map((entry) => entry.candidate);
}

/**
 * Selects the single highest-ranked ready `(nodeId, agentId, model)` candidate for lightweight
 * background utility inference across all online nodes.
 */
export function selectUtilityModelCandidate(
  readyAgents: readonly OrchestratorReadyAgent[],
  config: UtilityModelConfig,
  preferredNodeId?: string | null,
  preferredAgentId?: string | null,
): SelectedUtilityModel | null {
  return (
    rankUtilityModelCandidates(readyAgents, config, preferredNodeId, preferredAgentId)[0] ?? null
  );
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
