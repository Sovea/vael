import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type NodeListTaskFilesRequest,
  type NodeListTaskFilesResult,
  type NodeReadTaskFileRequest,
  type NodeReadTaskFileResult,
  type TaskFileEntry,
  VaelError,
} from "@vael/shared";

const DEFAULT_MAX_TEXT_BYTES = 512_000;
const MAX_IMAGE_BYTES = 4_000_000;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".sh": "text/x-shellscript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".sql": "text/x-sql",
  ".txt": "text/plain",
  ".log": "text/plain",
};

interface MountRootInfo {
  slug: string;
  logicalPath: string;
  realPath: string;
}

interface TaskSandboxContext {
  taskDir: string;
  workspaceDir: string;
  artifactsDir: string;
  specFile: string;
  workspaceReal: string | null;
  artifactsReal: string | null;
  specReal: string | null;
  mounts: MountRootInfo[];
  allowedRealRoots: string[];
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function isWithinRoot(candidateReal: string, rootReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${path.sep}`);
}

async function safeRealpath(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function buildTaskSandbox(dataDir: string, taskId: string): Promise<TaskSandboxContext> {
  if (!taskId || taskId.includes("/") || taskId.includes("\\") || taskId.includes("..")) {
    throw new VaelError("VALIDATION_ERROR", `Invalid taskId '${taskId}'`);
  }
  const taskDir = path.resolve(dataDir, "tasks", taskId);
  const workspaceDir = path.join(taskDir, "workspace");
  const artifactsDir = path.join(taskDir, "artifacts");
  const specFile = path.join(taskDir, "spec.md");

  const [workspaceReal, artifactsReal, specReal] = await Promise.all([
    safeRealpath(workspaceDir),
    safeRealpath(artifactsDir),
    safeRealpath(specFile),
  ]);

  const mounts: MountRootInfo[] = [];
  const reposDir = path.join(workspaceDir, "repos");
  try {
    const entries = await readdir(reposDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const logicalPath = path.join(reposDir, entry.name);
      const real = await safeRealpath(logicalPath);
      if (real) {
        mounts.push({ slug: entry.name, logicalPath, realPath: real });
      }
    }
  } catch {
    // Workspace repos/ may not exist yet
  }

  const allowedRealRoots: string[] = [];
  if (workspaceReal) allowedRealRoots.push(workspaceReal);
  if (artifactsReal) allowedRealRoots.push(artifactsReal);
  for (const m of mounts) {
    if (!allowedRealRoots.includes(m.realPath)) {
      allowedRealRoots.push(m.realPath);
    }
  }

  return {
    taskDir,
    workspaceDir,
    artifactsDir,
    specFile,
    workspaceReal,
    artifactsReal,
    specReal,
    mounts,
    allowedRealRoots,
  };
}

function assertAllowedRealPath(realTarget: string, ctx: TaskSandboxContext): void {
  const base = path.basename(realTarget);
  if (base === ".env.task") {
    throw new VaelError("FORBIDDEN", "Access to task environment file '.env.task' is restricted.");
  }
  if (ctx.specReal && realTarget === ctx.specReal) {
    return;
  }
  for (const root of ctx.allowedRealRoots) {
    if (isWithinRoot(realTarget, root)) {
      return;
    }
  }
  throw new VaelError(
    "FORBIDDEN",
    "Access denied: target path is outside this task's workspace and mounted repositories.",
  );
}

function normalizeRelativeDir(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.some((s) => s === "..")) {
    throw new VaelError("FORBIDDEN", "Path traversal ('..') is not allowed.");
  }
  return segments.join("/");
}

function normalizeInputFilePath(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//i, ""));
    }
  }
  // Strip optional hash or trailing line specifier if caller forgot to strip it
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx !== -1) {
    cleaned = cleaned.slice(0, hashIdx);
  }
  return cleaned.trim();
}

export async function listTaskFiles(
  dataDir: string,
  input: NodeListTaskFilesRequest,
): Promise<NodeListTaskFilesResult> {
  const ctx = await buildTaskSandbox(dataDir, input.taskId);
  const relDir = normalizeRelativeDir(input.relativeDir ?? "");
  const showHidden = Boolean(input.showHidden);

  const isArtifactsPath = relDir === "artifacts" || relDir.startsWith("artifacts/");
  let targetDir: string;
  if (!relDir) {
    targetDir = ctx.workspaceDir;
  } else if (isArtifactsPath) {
    const sub = relDir === "artifacts" ? "" : relDir.slice("artifacts/".length);
    targetDir = path.join(ctx.artifactsDir, sub);
  } else {
    targetDir = path.join(ctx.workspaceDir, relDir);
  }

  const realTarget = await safeRealpath(targetDir);
  if (!realTarget) {
    if (!relDir) {
      return {
        taskId: input.taskId,
        currentDir: "",
        parentDir: null,
        entries: [],
      };
    }
    throw new VaelError("NOT_FOUND", `Directory not found in task workspace: '${relDir}'`);
  }

  assertAllowedRealPath(realTarget, ctx);
  const targetStat = await stat(realTarget);
  if (!targetStat.isDirectory()) {
    throw new VaelError("VALIDATION_ERROR", `Path '${relDir}' is not a directory.`);
  }

  let dirents: import("node:fs").Dirent[];
  try {
    dirents = await readdir(targetDir, { withFileTypes: true });
  } catch (err) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Failed to read directory '${relDir}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const entries: TaskFileEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.name === ".git" || dirent.name === ".env.task") continue;
    if (!showHidden && dirent.name.startsWith(".")) continue;

    const fullChild = path.join(targetDir, dirent.name);
    const logicalChildPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
    try {
      const childReal = await safeRealpath(fullChild);
      if (!childReal) continue;
      // Only include entries whose realpath stays inside the task sandbox
      try {
        assertAllowedRealPath(childReal, ctx);
      } catch {
        continue;
      }
      const st = await stat(childReal);
      if (st.isDirectory()) {
        entries.push({
          name: dirent.name,
          path: logicalChildPath,
          kind: "dir",
          sizeBytes: null,
        });
      } else if (st.isFile()) {
        entries.push({
          name: dirent.name,
          path: logicalChildPath,
          kind: "file",
          sizeBytes: st.size,
        });
      }
    } catch {
      // Skip unreadable entries
    }
  }

  // At root, also surface artifacts/ (if non-empty) and task spec.md (if present & not shadowed)
  if (!relDir) {
    if (ctx.artifactsReal && !entries.some((e) => e.name === "artifacts")) {
      try {
        const artifactChildren = await readdir(ctx.artifactsReal);
        if (artifactChildren.length > 0) {
          entries.push({
            name: "artifacts",
            path: "artifacts",
            kind: "dir",
            sizeBytes: null,
          });
        }
      } catch {
        // Ignore unreadable artifacts dir
      }
    }
    if (ctx.specReal && !entries.some((e) => e.name === "spec.md")) {
      try {
        const st = await stat(ctx.specReal);
        if (st.isFile() && st.size > 0) {
          entries.push({
            name: "spec.md",
            path: "spec.md",
            kind: "file",
            sizeBytes: st.size,
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const parentDir = !relDir
    ? null
    : relDir.includes("/")
      ? relDir.slice(0, relDir.lastIndexOf("/"))
      : "";

  return {
    taskId: input.taskId,
    currentDir: relDir,
    parentDir,
    entries,
  };
}

async function resolveReadableCandidate(
  rawFilePath: string,
  ctx: TaskSandboxContext,
): Promise<string | null> {
  const normalized = normalizeInputFilePath(rawFilePath);
  if (!normalized) return null;

  const candidates: string[] = [];

  if (path.isAbsolute(normalized)) {
    candidates.push(normalized);
  } else {
    const cleanRel = normalized.replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleanRel.split("/").some((seg) => seg === "..")) {
      throw new VaelError("FORBIDDEN", "Path traversal ('..') is not allowed.");
    }

    if (cleanRel === "spec.md") {
      candidates.push(path.join(ctx.workspaceDir, "spec.md"), ctx.specFile);
    } else if (cleanRel.startsWith("artifacts/")) {
      candidates.push(
        path.join(ctx.artifactsDir, cleanRel.slice("artifacts/".length)),
        path.join(ctx.workspaceDir, cleanRel),
      );
    } else {
      candidates.push(path.join(ctx.workspaceDir, cleanRel));
      // Also allow bare repo-relative paths (e.g. "src/main/setup.ts") when uniquely resolvable in mounted repos
      for (const m of ctx.mounts) {
        candidates.push(path.join(m.logicalPath, cleanRel));
      }
      // Also allow bare artifact filename fallback
      candidates.push(path.join(ctx.artifactsDir, cleanRel));
    }
  }

  for (const candidate of candidates) {
    const real = await safeRealpath(candidate);
    if (!real) continue;
    try {
      const st = await stat(real);
      if (st.isFile()) {
        return real;
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function classifyDisplayLocation(
  realTarget: string,
  ctx: TaskSandboxContext,
): { displayPath: string; mountSlug: string | null; repoRelativePath: string | null } {
  for (const m of ctx.mounts) {
    if (isWithinRoot(realTarget, m.realPath)) {
      const rel = toPosixPath(path.relative(m.realPath, realTarget));
      return {
        displayPath: rel ? `repos/${m.slug}/${rel}` : `repos/${m.slug}`,
        mountSlug: m.slug,
        repoRelativePath: rel,
      };
    }
  }
  if (ctx.workspaceReal && isWithinRoot(realTarget, ctx.workspaceReal)) {
    const rel = toPosixPath(path.relative(ctx.workspaceReal, realTarget));
    return { displayPath: rel, mountSlug: null, repoRelativePath: null };
  }
  if (ctx.artifactsReal && isWithinRoot(realTarget, ctx.artifactsReal)) {
    const rel = toPosixPath(path.relative(ctx.artifactsReal, realTarget));
    return { displayPath: `artifacts/${rel}`, mountSlug: null, repoRelativePath: null };
  }
  if (ctx.specReal && realTarget === ctx.specReal) {
    return { displayPath: "spec.md", mountSlug: null, repoRelativePath: null };
  }
  return { displayPath: path.basename(realTarget), mountSlug: null, repoRelativePath: null };
}

export async function readTaskFile(
  dataDir: string,
  input: NodeReadTaskFileRequest,
): Promise<NodeReadTaskFileResult> {
  const ctx = await buildTaskSandbox(dataDir, input.taskId);
  const normalized = normalizeInputFilePath(input.filePath);
  if (!normalized) {
    throw new VaelError("VALIDATION_ERROR", "filePath is required.");
  }

  // Immediately reject obvious attempts to read .env.task even before stat
  if (path.basename(normalized) === ".env.task") {
    throw new VaelError("FORBIDDEN", "Access to task environment file '.env.task' is restricted.");
  }

  const realTarget = await resolveReadableCandidate(normalized, ctx);
  if (!realTarget) {
    // If an absolute path outside the sandbox was requested and doesn't exist, still enforce sandbox error if it clearly isn't inside taskDir
    if (path.isAbsolute(normalized)) {
      const resolvedAbs = path.resolve(normalized);
      const insideAny = ctx.allowedRealRoots.some((r) => isWithinRoot(resolvedAbs, r));
      if (!insideAny) {
        throw new VaelError(
          "FORBIDDEN",
          "Access denied: target path is outside this task's workspace and mounted repositories.",
        );
      }
    }
    throw new VaelError("NOT_FOUND", `File not found in task workspace: '${input.filePath}'`);
  }

  assertAllowedRealPath(realTarget, ctx);

  const fileStat = await stat(realTarget);
  const sizeBytes = fileStat.size;
  const ext = path.extname(realTarget).toLowerCase();
  const loc = classifyDisplayLocation(realTarget, ctx);

  // Image preview (excluding SVG which is safer rendered as text or image; we allow SVG as image data URL cleanly)
  const imageMime = IMAGE_MIME_BY_EXT[ext];
  if (imageMime) {
    if (sizeBytes > MAX_IMAGE_BYTES) {
      return {
        taskId: input.taskId,
        displayPath: loc.displayPath,
        absolutePath: realTarget,
        mountSlug: loc.mountSlug,
        repoRelativePath: loc.repoRelativePath,
        kind: "binary",
        mimeType: imageMime,
        sizeBytes,
        truncated: true,
        content: null,
      };
    }
    const fh = await open(realTarget, "r");
    try {
      const buf = Buffer.alloc(sizeBytes);
      const { bytesRead } = await fh.read(buf, 0, sizeBytes, 0);
      const b64 = buf.subarray(0, bytesRead).toString("base64");
      return {
        taskId: input.taskId,
        displayPath: loc.displayPath,
        absolutePath: realTarget,
        mountSlug: loc.mountSlug,
        repoRelativePath: loc.repoRelativePath,
        kind: "image",
        mimeType: imageMime,
        sizeBytes,
        truncated: false,
        content: `data:${imageMime};base64,${b64}`,
      };
    } finally {
      await fh.close();
    }
  }

  const maxBytes = input.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const bytesToRead = Math.min(sizeBytes, maxBytes);
  const fh = await open(realTarget, "r");
  let buf: Buffer;
  try {
    buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, 0);
    buf = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }

  // Detect binary content by checking for NUL bytes in the leading slice
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) {
    return {
      taskId: input.taskId,
      displayPath: loc.displayPath,
      absolutePath: realTarget,
      mountSlug: loc.mountSlug,
      repoRelativePath: loc.repoRelativePath,
      kind: "binary",
      mimeType: "application/octet-stream",
      sizeBytes,
      truncated: false,
      content: null,
    };
  }

  return {
    taskId: input.taskId,
    displayPath: loc.displayPath,
    absolutePath: realTarget,
    mountSlug: loc.mountSlug,
    repoRelativePath: loc.repoRelativePath,
    kind: "text",
    mimeType: TEXT_MIME_BY_EXT[ext] ?? "text/plain",
    sizeBytes,
    truncated: sizeBytes > maxBytes,
    content: buf.toString("utf8"),
  };
}
