import { BRAND } from "@vael/shared";
import { normalizeHubUrl } from "../../common/utils/window.js";

export type ParsedDesktopDeepLink =
  | { readonly kind: "open-task"; readonly taskId: string }
  | { readonly kind: "open-hub"; readonly url: string }
  | { readonly kind: "pair-machine"; readonly uri: string };

/**
 * Parses OS protocol deep links registered by Vael Desktop:
 * - `<brand>://task/<taskId>` or `<brand>://?task=<taskId>`
 * - `<brand>://hub?url=<hubUrl>`
 * - `<pairScheme>://...` / `<pairScheme>s://...`
 */
export function parseDesktopDeepLink(rawUri: string): ParsedDesktopDeepLink | null {
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  const pairPrefix = `${BRAND.pairScheme.toLowerCase()}://`;
  const securePairPrefix = `${BRAND.pairScheme.toLowerCase()}s://`;
  if (lower.startsWith(pairPrefix) || lower.startsWith(securePairPrefix)) {
    return { kind: "pair-machine", uri: trimmed };
  }

  const appPrefix = `${BRAND.cli.toLowerCase()}://`;
  if (!lower.startsWith(appPrefix)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathSegments = parsed.pathname.split("/").filter(Boolean);

    if (host === "task") {
      const taskId = pathSegments[0] ?? parsed.searchParams.get("id") ?? "";
      if (taskId.trim()) {
        return { kind: "open-task", taskId: taskId.trim() };
      }
    }

    const queryTask = parsed.searchParams.get("task");
    if (queryTask?.trim()) {
      return { kind: "open-task", taskId: queryTask.trim() };
    }

    if (host === "hub") {
      const target = normalizeHubUrl(parsed.searchParams.get("url") ?? "");
      if (target) {
        return { kind: "open-hub", url: target };
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Extracts the first valid Vael protocol URL from Electron `process.argv` (used on Windows/Linux
 * second-instance and cold-start protocol invocations).
 */
export function extractDeepLinkFromArgv(argv: readonly string[]): ParsedDesktopDeepLink | null {
  for (const arg of argv) {
    const parsed = parseDesktopDeepLink(arg);
    if (parsed) return parsed;
  }
  return null;
}
