import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parses a systemd-compatible `KEY=VALUE` environment file (`<dataDir>/env`):
 * - Ignores blank lines and `#` comments.
 * - Accepts optional leading `export `.
 * - Supports double-quoted (`\"`, `\\`, `\n`, `\r`, `\t`), single-quoted (literal),
 *   and unquoted values (stripping trailing whitespace-delimited `# comments`).
 */
export function parseEnvFileContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trimStart()
      : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!ENV_KEY_PATTERN.test(key)) continue;

    const rawVal = withoutExport.slice(eqIdx + 1).trim();
    let value = rawVal;
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      value = rawVal
        .slice(1, -1)
        .replace(/\\([nrt"\\])/g, (_m, ch: string) =>
          ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch,
        );
    } else if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
      value = rawVal.slice(1, -1);
    } else {
      const commentIdx = rawVal.search(/\s+#/);
      value = (commentIdx >= 0 ? rawVal.slice(0, commentIdx) : rawVal).trim();
    }

    result[key] = value;
  }
  return result;
}

export function dataDirEnvFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "env");
}

/**
 * Extracts `--data-dir <dir>` or `--data-dir=<dir>` from a CLI argv slice so callers can
 * locate `<dataDir>/env` before parsing environment-backed options.
 */
export function extractDataDirFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (next?.trim()) return next.trim();
      i += 1;
    } else if (arg?.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val) return val;
    }
  }
  return undefined;
}

/**
 * Loads `<dataDir>/env` into `targetEnv` (default `process.env`) without overriding variables
 * already explicitly set in `targetEnv`. Provides uniform persistent environment support across
 * Linux (systemd/detached), macOS (launchd/detached), and Windows (Task Scheduler/detached).
 */
export function loadDataDirEnvFileSync(
  dataDir: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): { exists: boolean; filePath: string; loadedKeys: string[] } {
  const filePath = dataDirEnvFilePath(dataDir);
  if (!existsSync(filePath)) {
    return { exists: false, filePath, loadedKeys: [] };
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { exists: false, filePath, loadedKeys: [] };
  }

  const parsed = parseEnvFileContent(raw);
  const loadedKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
      loadedKeys.push(key);
    }
  }
  return { exists: true, filePath, loadedKeys };
}
