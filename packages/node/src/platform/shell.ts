import { access } from "node:fs/promises";

export interface ResolvedShell {
  shell: string;
  args: string[];
}

/**
 * Resolves the user's preferred interactive shell on Linux, macOS, and Windows.
 */
export async function resolveDefaultShell(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  canAccess?: (filePath: string) => Promise<boolean>;
}): Promise<ResolvedShell> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const canAccess =
    options?.canAccess ??
    (async (p: string) => {
      try {
        await access(p);
        return true;
      } catch {
        return false;
      }
    });

  if (platform === "win32") {
    return { shell: env.COMSPEC || "powershell.exe", args: [] };
  }

  const candidates = [env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"].filter((s): s is string =>
    Boolean(s && s.trim().length > 0),
  );
  for (const candidate of candidates) {
    if (await canAccess(candidate)) {
      return {
        shell: candidate,
        args: platform === "darwin" ? ["-l"] : [],
      };
    }
  }
  return { shell: "/bin/sh", args: [] };
}
