export interface ParsedFileReference {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface ParsedTaskLink {
  taskId: string;
  runId?: string;
}

export const VAEL_FILE_HASH_PREFIX = "#vael-file=";
export const VAEL_TASK_HASH_PREFIX = "#vael-task=";

const VAEL_TASK_ID_REGEX = /^tsk_\d{8}_[a-z0-9]{6,16}$/i;

export function isVaelTaskId(raw: string): boolean {
  return VAEL_TASK_ID_REGEX.test(raw.trim());
}

export function encodeVaelTaskHref(ref: ParsedTaskLink): string {
  const params = new URLSearchParams();
  params.set("task", ref.taskId);
  if (ref.runId) params.set("run", ref.runId);
  return `${VAEL_TASK_HASH_PREFIX}${encodeURIComponent(params.toString())}`;
}

export function parseVaelTaskLink(rawHref: string, currentOrigin?: string): ParsedTaskLink | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(VAEL_TASK_HASH_PREFIX)) {
    const rawPayload = trimmed.slice(VAEL_TASK_HASH_PREFIX.length);
    let decoded = rawPayload;
    try {
      decoded = decodeURIComponent(rawPayload);
    } catch {
      decoded = rawPayload;
    }
    const params = new URLSearchParams(decoded);
    const taskId = (params.get("task") ?? params.get("taskId") ?? "").trim();
    if (!taskId || !isVaelTaskId(taskId)) return null;
    const runId = (params.get("run") ?? params.get("runId") ?? "").trim() || undefined;
    return { taskId, runId };
  }

  // Relative in-app deep link: /?task=tsk_...(&run=run_...) or ?task=tsk_...
  if (trimmed.startsWith("/?") || trimmed.startsWith("?")) {
    const query = trimmed.startsWith("/?") ? trimmed.slice(2) : trimmed.slice(1);
    const params = new URLSearchParams(query.split("#")[0] ?? "");
    const taskId = (params.get("task") ?? params.get("taskId") ?? "").trim();
    if (!taskId || !isVaelTaskId(taskId)) return null;
    const runId = (params.get("run") ?? params.get("runId") ?? "").trim() || undefined;
    return { taskId, runId };
  }

  // Same-origin full URL deep link: https://<current-host>/?task=tsk_...(&run=run_...)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const originToMatch =
        currentOrigin ?? (typeof window !== "undefined" ? window.location.origin : undefined);
      if (originToMatch && parsed.origin !== originToMatch) {
        return null;
      }
      if (parsed.pathname !== "/" && parsed.pathname !== "") {
        return null;
      }
      const taskId = (
        parsed.searchParams.get("task") ??
        parsed.searchParams.get("taskId") ??
        ""
      ).trim();
      if (!taskId || !isVaelTaskId(taskId)) return null;
      const runId =
        (parsed.searchParams.get("run") ?? parsed.searchParams.get("runId") ?? "").trim() ||
        undefined;
      return { taskId, runId };
    } catch {
      return null;
    }
  }

  return null;
}

export function isExternalHref(raw: string): boolean {
  return /^(https?:|ftp:|mailto:|tel:|xmpp:)/i.test(raw.trim());
}

function isDangerousScheme(raw: string): boolean {
  return /^(javascript|vbscript|data):/i.test(raw.trim());
}

function hasNonFileUriScheme(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^(?:file:\/\/|sandbox:(?:\/\/)?)/i.test(trimmed)) return false;
  if (trimmed.startsWith("//")) return true;
  // Explicit scheme://... other than file:// or sandbox:// (e.g. vscode://, slack://, obsidian://)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return true;
  // Windows drive letter path like C:/... or C:\...
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  // Colon-separated non-file URI schemes like about:blank, blob:..., urn:...
  // Exclude filenames with trailing line/col specifiers such as AGENTS.md:42 or foo.ts:10-20 or foo.ts:10:5
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:(?!\d+(?:[:-]\d+)?(?:#.*)?$)/.test(trimmed)) {
    return true;
  }
  return false;
}

export function decodeVaelFileHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed.startsWith(VAEL_FILE_HASH_PREFIX)) return null;
  const encoded = trimmed.slice(VAEL_FILE_HASH_PREFIX.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function encodeVaelFileHref(rawHref: string): string {
  return `${VAEL_FILE_HASH_PREFIX}${encodeURIComponent(rawHref.trim())}`;
}

export function parseFileReference(rawInput: string): ParsedFileReference | null {
  const decoded = decodeVaelFileHref(rawInput);
  let raw = (decoded ?? rawInput).trim();
  if (!raw || isExternalHref(raw) || isDangerousScheme(raw) || raw.startsWith("#")) {
    return null;
  }
  if (hasNonFileUriScheme(raw)) {
    return null;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;

  // Match #L10 or #L10-L25 or #L10-25
  const hashLineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(raw);
  if (hashLineMatch?.[1]) {
    startLine = Number.parseInt(hashLineMatch[1], 10);
    if (hashLineMatch[2]) {
      endLine = Number.parseInt(hashLineMatch[2], 10);
    }
    raw = raw.slice(0, hashLineMatch.index);
  } else {
    // Strip any non-line hash fragment
    const hashIdx = raw.indexOf("#");
    if (hashIdx !== -1) {
      raw = raw.slice(0, hashIdx);
    }
    // Match trailing :42, :42-58, or :42:5 (avoiding Windows drive letter like C:\)
    const colonLineMatch = /:(\d+)(?:-(\d+)|:\d+)?$/.exec(raw);
    if (colonLineMatch?.[1] && colonLineMatch.index > 1) {
      startLine = Number.parseInt(colonLineMatch[1], 10);
      if (colonLineMatch[2]) {
        endLine = Number.parseInt(colonLineMatch[2], 10);
      }
      raw = raw.slice(0, colonLineMatch.index);
    }
  }

  if (/^(?:file:\/\/|sandbox:(?:\/\/)?)/i.test(raw)) {
    const withoutScheme = raw.replace(/^(?:file:\/\/|sandbox:(?:\/\/)?)/i, "");
    try {
      raw = decodeURIComponent(withoutScheme);
    } catch {
      raw = withoutScheme;
    }
    // Normalize Windows file:///C:/... or sandbox:/C:/... -> C:/...
    if (/^\/[a-zA-Z]:[\\/]/.test(raw)) {
      raw = raw.slice(1);
    }
  }

  raw = raw.trim();
  if (!raw) return null;

  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    const tmp = startLine;
    startLine = endLine;
    endLine = tmp;
  }

  return { path: raw, startLine, endLine };
}

/**
 * URL transform hook for @pierre/words.
 *
 * @pierre/words always runs its own `defaultUrlTransform` after our custom hook,
 * which strips `href` from any URL whose scheme is not http/https/ftp/mailto/tel/xmpp
 * (dropping `file://...`, `AGENTS.md:42`, and Windows `C:/...` paths).
 * Encoding valid local file links into a same-page `#vael-file=...` hash lets them
 * pass `defaultUrlTransform` cleanly while guaranteeing zero full-page navigation
 * side effects even if clicked without JS interception.
 */
export function safeMarkdownUrlTransform(
  url: string,
  key: "href" | "src",
  canOpenFile = true,
): string | null {
  const trimmed = url.trim();
  if (!trimmed || isDangerousScheme(trimmed)) {
    return null;
  }
  if (key === "src") {
    if (/^(?:file|sandbox):/i.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  const taskLink = parseVaelTaskLink(trimmed);
  if (taskLink) {
    return encodeVaelTaskHref(taskLink);
  }
  if (isExternalHref(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  if (canOpenFile && parseFileReference(trimmed)) {
    return encodeVaelFileHref(trimmed);
  }
  return null;
}

export function resolveRunScopedFileReference(
  ref: ParsedFileReference,
  cwdScope: string | undefined,
): ParsedFileReference {
  const cleanPath = ref.path.trim().replace(/\\/g, "/");
  const isAbsolute =
    cleanPath.startsWith("/") || /^[A-Za-z]:\//.test(cleanPath) || /^file:\/\//i.test(cleanPath);
  const normalizedRel = cleanPath.replace(/^\.\//, "");
  const scope = (cwdScope ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    !isAbsolute &&
    scope &&
    scope !== "." &&
    !normalizedRel.startsWith("repos/") &&
    !normalizedRel.startsWith("artifacts/") &&
    normalizedRel !== "spec.md"
  ) {
    return { ...ref, path: `${scope}/${normalizedRel}` };
  }
  return ref;
}
