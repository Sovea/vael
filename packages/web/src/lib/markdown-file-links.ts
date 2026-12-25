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
    if (isExternalHref(trimmed)) {
      return trimmed;
    }
    if (canOpenFile && parseFileReference(trimmed)) {
      return encodeVaelFileHref(trimmed);
    }
    return null;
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

function isAbsoluteFilePath(filePath: string): boolean {
  return (
    filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath) || /^file:\/\//i.test(filePath)
  );
}

function normalizePosixPath(raw: string): string {
  const slashNorm = raw.trim().replace(/\\/g, "/");
  const leadingSlash = slashNorm.startsWith("/");
  const driveMatch = /^[A-Za-z]:\//.exec(slashNorm);
  const prefix = driveMatch ? driveMatch[0] : leadingSlash ? "/" : "";
  const rest = prefix ? slashNorm.slice(prefix.length) : slashNorm;
  const parts = rest.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  return `${prefix}${stack.join("/")}`;
}

function stripTrailingQuery(rawPath: string): string {
  const qIdx = rawPath.indexOf("?");
  return qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
}

function safeDecodeUriPath(rawPath: string): string {
  if (!rawPath.includes("%")) return rawPath;
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

export function getParentDirectory(filePath: string): string {
  const normalized = normalizePosixPath(filePath);
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx <= 0) return "";
  return normalized.slice(0, slashIdx);
}

/**
 * Resolves a Markdown link relative to an optional base directory (such as the
 * directory of a Markdown file being previewed in the side panel).
 */
export function resolveRelativeFileReference(
  ref: ParsedFileReference,
  baseDir?: string,
): ParsedFileReference {
  const cleanPath = ref.path.trim().replace(/\\/g, "/");
  const scope = (baseDir ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!scope || scope === "." || isAbsoluteFilePath(cleanPath)) {
    return ref;
  }
  const normalizedRel = cleanPath.replace(/^\.\//, "");
  if (
    normalizedRel.startsWith("repos/") ||
    normalizedRel.startsWith("artifacts/") ||
    normalizedRel === "spec.md"
  ) {
    return { ...ref, path: normalizePosixPath(normalizedRel) };
  }
  return { ...ref, path: normalizePosixPath(`${scope}/${cleanPath}`) };
}

/**
 * Builds an ordered list of deduplicated workspace/host file path candidates for
 * a Markdown `![alt](src)` image reference. Tries baseDir-relative paths first
 * (for run `cwdScope` or previewed `.md` files), then falls back to the raw
 * workspace-relative path (plus URI-decoded variants when `%` escapes are used).
 */
export function resolveMarkdownImageCandidates(rawPath: string, baseDir?: string): string[] {
  const trimmed = stripTrailingQuery(rawPath.trim()).replace(/\\/g, "/");
  if (!trimmed) return [];

  const variants = [trimmed];
  const decoded = safeDecodeUriPath(trimmed);
  if (decoded !== trimmed) {
    variants.push(decoded);
  }

  const scope = (baseDir ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const out: string[] = [];
  const pushUnique = (candidate: string) => {
    const clean = candidate.trim();
    if (clean && !out.includes(clean)) {
      out.push(clean);
    }
  };

  for (const variant of variants) {
    if (isAbsoluteFilePath(variant)) {
      pushUnique(normalizePosixPath(variant));
      continue;
    }
    const workspaceRel = normalizePosixPath(variant);
    if (scope && scope !== ".") {
      const joined = normalizePosixPath(`${scope}/${variant}`);
      pushUnique(joined);
    }
    pushUnique(workspaceRel);
  }

  return out;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function readHtmlAttr(tagHtml: string, attrName: string): string | null {
  const regex = new RegExp(`\\b${attrName}="([^"]*)"`, "i");
  const match = regex.exec(tagHtml);
  return match?.[1] !== undefined ? decodeHtmlEntities(match[1]) : null;
}

export interface ResolvedInlineImage {
  src: string;
  resolvedPath: string;
  width?: number;
  height?: number;
}

/**
 * Rewrites `@pierre/words` generated `<img ...>` tags for local workspace image
 * references (`#vael-file=...`):
 * - Cache hit -> renders the authenticated blob/data URL directly with zero flicker
 * - Cache miss -> emits a phrasing loading slot with no `src` so the browser never
 *   fires a bogus relative HTTP request or shows a broken-image icon
 * - External http(s) URL -> preserved as-is with `loading="lazy"`
 */
export function transformMarkdownImageTag(
  imgHtml: string,
  options: {
    baseDir?: string;
    lookupCached: (candidates: readonly string[]) => ResolvedInlineImage | null;
    lookupDimensions?: (candidates: readonly string[]) => { width: number; height: number } | null;
  },
): string {
  const src = readHtmlAttr(imgHtml, "src");
  if (!src) return imgHtml;

  if (!src.startsWith(VAEL_FILE_HASH_PREFIX)) {
    if (/\bloading=/i.test(imgHtml)) return imgHtml;
    return imgHtml.replace(/\/?>$/, ' loading="lazy" />');
  }

  const parsed = parseFileReference(src);
  if (!parsed) return "";

  const alt = readHtmlAttr(imgHtml, "alt") ?? "";
  const title = readHtmlAttr(imgHtml, "title");
  const candidates = resolveMarkdownImageCandidates(parsed.path, options.baseDir);
  const cached = options.lookupCached(candidates);

  if (cached) {
    const titleAttr = title ? ` title="${escapeHtmlAttr(title)}"` : "";
    const dims =
      cached.width && cached.height
        ? { width: cached.width, height: cached.height }
        : (options.lookupDimensions?.(candidates) ?? null);
    const dimAttrs =
      dims && dims.width > 0 && dims.height > 0
        ? ` width="${Math.round(dims.width)}" height="${Math.round(dims.height)}"`
        : "";
    return `<img data-markdown="img" src="${escapeHtmlAttr(cached.src)}" alt="${escapeHtmlAttr(alt)}"${titleAttr}${dimAttrs} data-vael-image-path="${escapeHtmlAttr(cached.resolvedPath)}" data-vael-image-state="loaded" loading="lazy" />`;
  }

  const knownDims = options.lookupDimensions?.(candidates) ?? null;
  const slotStyleAttr =
    knownDims && knownDims.width > 0 && knownDims.height > 0
      ? ` data-vael-image-sized="true" style="aspect-ratio: ${Math.round(knownDims.width)} / ${Math.round(knownDims.height)}; width: min(100%, ${Math.round(knownDims.width)}px); max-height: 480px;"`
      : "";
  const label = alt || parsed.path;
  return `<span data-vael-image-slot="loading" data-vael-image-raw="${escapeHtmlAttr(parsed.path)}" data-vael-image-alt="${escapeHtmlAttr(alt)}"${title ? ` data-vael-image-title="${escapeHtmlAttr(title)}"` : ""}${slotStyleAttr}><span data-vael-image-pulse="true" aria-hidden="true"></span><span data-vael-image-label="true">${escapeHtmlAttr(label)}</span></span>`;
}
