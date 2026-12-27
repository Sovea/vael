import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveSidecarChildEnv } from "../runtime/shell-env.js";

const execFileAsync = promisify(execFile);

export type SupportedEditorId = "vscode" | "cursor" | "zed" | "windsurf";

export interface EditorLaunchSpec {
  readonly id: SupportedEditorId;
  readonly label: string;
  readonly posixCommand: string;
  readonly winCommand: string;
  readonly macAppName: string;
  readonly usesGotoFlag: boolean;
}

export const SUPPORTED_EDITORS: Readonly<Record<SupportedEditorId, EditorLaunchSpec>> = {
  vscode: {
    id: "vscode",
    label: "VS Code",
    posixCommand: "code",
    winCommand: "code.cmd",
    macAppName: "Visual Studio Code",
    usesGotoFlag: true,
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    posixCommand: "cursor",
    winCommand: "cursor.cmd",
    macAppName: "Cursor",
    usesGotoFlag: true,
  },
  zed: {
    id: "zed",
    label: "Zed",
    posixCommand: "zed",
    winCommand: "zed.exe",
    macAppName: "Zed",
    usesGotoFlag: false,
  },
  windsurf: {
    id: "windsurf",
    label: "Windsurf",
    posixCommand: "windsurf",
    winCommand: "windsurf.cmd",
    macAppName: "Windsurf",
    usesGotoFlag: true,
  },
};

export type RunExternalCommand = (
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; windowsHide?: boolean },
) => Promise<void>;

async function defaultRunCommand(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; windowsHide?: boolean },
): Promise<void> {
  await execFileAsync(command, [...args], {
    env: options.env,
    timeout: 8_000,
    windowsHide: options.windowsHide ?? true,
  });
}

export function normalizeEditorId(raw?: string | null): SupportedEditorId {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (
    normalized === "vscode" ||
    normalized === "cursor" ||
    normalized === "zed" ||
    normalized === "windsurf"
  ) {
    return normalized;
  }
  return "vscode";
}

export function validateExistingAbsolutePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new Error("Path must be an absolute local filesystem path.");
  }
  const resolved = path.resolve(trimmed);
  if (!existsSync(resolved)) {
    throw new Error(`Path does not exist on this machine: ${resolved}`);
  }
  return resolved;
}

export interface ExternalAppDeps {
  readonly platform?: NodeJS.Platform;
  readonly runCommand?: RunExternalCommand;
  readonly resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
  readonly validatePath?: (rawPath: string) => string;
}

/**
 * Opens a local file or directory in an allowlisted external code editor (VS Code, Cursor, Zed,
 * Windsurf) using `execFile` with explicit argument arrays (zero shell interpolation).
 */
export async function launchExternalEditor(
  input: { readonly path: string; readonly editorId?: string; readonly line?: number },
  deps: ExternalAppDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const run = deps.runCommand ?? defaultRunCommand;
  const targetPath = (deps.validatePath ?? validateExistingAbsolutePath)(input.path);
  const spec = SUPPORTED_EDITORS[normalizeEditorId(input.editorId)];
  const env = deps.resolveEnv
    ? await deps.resolveEnv()
    : await resolveSidecarChildEnv({ platform });

  const lineArg =
    typeof input.line === "number" && Number.isInteger(input.line) && input.line > 0
      ? `${targetPath}:${input.line}`
      : targetPath;

  const cliCommand = platform === "win32" ? spec.winCommand : spec.posixCommand;
  const cliArgs = spec.usesGotoFlag && input.line ? ["--goto", lineArg] : [lineArg];

  try {
    await run(cliCommand, cliArgs, { env, windowsHide: true });
    return;
  } catch (err) {
    if (platform === "darwin") {
      await run("open", ["-a", spec.macAppName, targetPath], { env });
      return;
    }
    throw new Error(
      `Failed to open ${spec.label} (${err instanceof Error ? err.message : String(err)}). Ensure '${cliCommand}' is installed on PATH.`,
    );
  }
}

/**
 * Opens a local directory (or parent directory of a file) in the platform's native terminal.
 */
export async function launchExternalTerminal(
  rawPath: string,
  deps: ExternalAppDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const run = deps.runCommand ?? defaultRunCommand;
  const resolved = (deps.validatePath ?? validateExistingAbsolutePath)(rawPath);
  const targetDir = (() => {
    try {
      return statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    } catch {
      return resolved;
    }
  })();
  const env = deps.resolveEnv
    ? await deps.resolveEnv()
    : await resolveSidecarChildEnv({ platform });

  if (platform === "darwin") {
    await run("open", ["-a", "Terminal", targetDir], { env });
    return;
  }

  if (platform === "win32") {
    try {
      await run("wt.exe", ["-d", targetDir], { env, windowsHide: false });
      return;
    } catch {
      await run(
        "powershell.exe",
        ["-NoExit", "-Command", `Set-Location -LiteralPath '${targetDir.replace(/'/g, "''")}'`],
        { env, windowsHide: false },
      );
      return;
    }
  }

  await run("x-terminal-emulator", ["--working-directory", targetDir], { env });
}
