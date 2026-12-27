import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execGit } from "../src/git.js";

export async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function initTempGitRepo(
  dir: string,
  files: Record<string, string>,
  options: { branch?: string; commitMessage?: string } = {},
): Promise<void> {
  const branch = options.branch ?? "main";
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", branch], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  await execGit(["config", "core.autocrlf", "false"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", options.commitMessage ?? "initial commit"], dir);
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}
