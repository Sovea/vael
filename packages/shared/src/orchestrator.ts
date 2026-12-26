import { z } from "zod";
import type { AgentProfile, OrchestratorReadyAgent } from "./domain.js";

export const UnschedulablePresetSchema = z.object({
  profileId: z.string(),
  name: z.string(),
  reason: z.string(),
});
export type UnschedulablePreset = z.infer<typeof UnschedulablePresetSchema>;

export interface PresetSchedulability {
  schedulable: boolean;
  matchingNodeIds: string[];
  matchingNodeNames: string[];
  reason: string | null;
}

export interface SchedulabilityNodeSummary {
  id: string;
  name: string;
  tags: readonly string[];
  agents?: readonly string[];
}

function nodeMatchesTags(nodeTags: readonly string[], requiredTags: readonly string[]): boolean {
  if (requiredTags.length === 0) return true;
  const have = new Set(nodeTags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  return requiredTags.every((tag) => have.has(tag));
}

/**
 * Evaluates whether an Orchestrator Execution Preset can be dispatched right now given the
 * live online fleet and ready providers. Shared between daemon filtering and web UI status.
 */
export function evaluatePresetSchedulability(
  profile: Pick<AgentProfile, "id" | "name" | "enabled" | "agentId" | "nodeTags">,
  readyAgents: readonly Pick<
    OrchestratorReadyAgent,
    "nodeId" | "nodeName" | "nodeTags" | "agentId"
  >[],
  options?: {
    onlineNodes?: readonly SchedulabilityNodeSummary[];
    allowMockAgent?: boolean;
    providerName?: string;
  },
): PresetSchedulability {
  if (!profile.enabled) {
    return {
      schedulable: false,
      matchingNodeIds: [],
      matchingNodeNames: [],
      reason: "Preset is disabled",
    };
  }

  const requiredTags = profile.nodeTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  const label = options?.providerName ?? profile.agentId;
  const isMock = profile.agentId === "mock" || profile.agentId.startsWith("mock:");

  if (isMock && options?.allowMockAgent && options.onlineNodes) {
    const mockNodes = options.onlineNodes.filter((n) => !n.agents || n.agents.includes("mock"));
    if (mockNodes.length === 0) {
      return {
        schedulable: false,
        matchingNodeIds: [],
        matchingNodeNames: [],
        reason: "No online machine supports the mock runtime",
      };
    }
    const matching = mockNodes.filter((n) => nodeMatchesTags(n.tags, requiredTags));
    if (matching.length === 0) {
      return {
        schedulable: false,
        matchingNodeIds: [],
        matchingNodeNames: [],
        reason: `No online machine matches tags: ${profile.nodeTags.join(", ")}`,
      };
    }
    return {
      schedulable: true,
      matchingNodeIds: matching.map((n) => n.id),
      matchingNodeNames: matching.map((n) => n.name),
      reason: null,
    };
  }

  if (options?.onlineNodes && options.onlineNodes.length === 0) {
    return {
      schedulable: false,
      matchingNodeIds: [],
      matchingNodeNames: [],
      reason: "No execution machines are currently online",
    };
  }

  const providerMatches = readyAgents.filter((a) => a.agentId === profile.agentId);
  if (providerMatches.length === 0) {
    return {
      schedulable: false,
      matchingNodeIds: [],
      matchingNodeNames: [],
      reason: `${label} is not ready on any online machine`,
    };
  }

  const tagMatches = providerMatches.filter((a) => nodeMatchesTags(a.nodeTags, requiredTags));
  if (tagMatches.length === 0) {
    return {
      schedulable: false,
      matchingNodeIds: [],
      matchingNodeNames: [],
      reason: `No online machine running ${label} matches tags: ${profile.nodeTags.join(", ")}`,
    };
  }

  const matchingNodeIds: string[] = [];
  const matchingNodeNames: string[] = [];
  const seen = new Set<string>();
  for (const m of tagMatches) {
    if (seen.has(m.nodeId)) continue;
    seen.add(m.nodeId);
    matchingNodeIds.push(m.nodeId);
    matchingNodeNames.push(m.nodeName);
  }

  return {
    schedulable: true,
    matchingNodeIds,
    matchingNodeNames,
    reason: null,
  };
}

/**
 * Formats an Execution Preset's concrete runtime specification (agent/model, effort/options,
 * read-only boundary, and target machine tags) so both Lead prompts and UI rows surface facts first.
 */
export function formatPresetRuntimeParts(
  profile: Pick<
    AgentProfile,
    "agentId" | "model" | "providerOptions" | "readOnly" | "permissionMode" | "nodeTags"
  >,
): string[] {
  const parts: string[] = [`${profile.agentId}/${profile.model || "default"}`];
  const sortedOptionValues = Object.entries(profile.providerOptions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v.trim())
    .filter(Boolean);
  for (const val of sortedOptionValues) {
    parts.push(val);
  }
  if (profile.readOnly) {
    parts.push("read-only");
  }
  if (profile.nodeTags.length > 0) {
    parts.push(`tags: ${profile.nodeTags.join(",")}`);
  }
  return parts;
}
