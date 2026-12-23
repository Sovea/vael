const ROOT_VALUE_OPTIONS = new Set(["--url", "--token"]);
const ROOT_BOOLEAN_OPTIONS = new Set(["--json"]);

/**
 * Rewrites `update --version <target>` (and `--version=<target>`) to `--target`
 * before Commander parses root options.
 *
 * Without this, Commander's root `.version()` handler eagerly intercepts `--version`
 * anywhere in argv, prints the installed CLI version, and exits before the `update`
 * subcommand ever runs.
 */
export function normalizeCliArgv(argv: readonly string[]): string[] {
  const out = [...argv];
  let idx = 2;

  while (idx < out.length) {
    const token = out[idx];
    if (token === undefined) break;
    if (token === "--") return out;

    if (ROOT_VALUE_OPTIONS.has(token)) {
      idx += 2;
      continue;
    }
    if (token.startsWith("--url=") || token.startsWith("--token=")) {
      idx += 1;
      continue;
    }
    if (ROOT_BOOLEAN_OPTIONS.has(token)) {
      idx += 1;
      continue;
    }
    if (token.startsWith("-")) {
      // A root flag (e.g. `--version`, `-V`, `--help`) appeared before any subcommand.
      return out;
    }
    break;
  }

  if (out[idx] !== "update") {
    return out;
  }

  for (let j = idx + 1; j < out.length; j += 1) {
    const token = out[j];
    if (token === undefined || token === "--") break;
    if (token === "--version") {
      out[j] = "--target";
    } else if (token.startsWith("--version=")) {
      out[j] = `--target=${token.slice("--version=".length)}`;
    }
  }

  return out;
}

export function resolveUpdateTargetVersion(
  positionalTarget: string | undefined,
  targetOpt: string | undefined,
  versionOpt: string | undefined,
): string {
  const candidates = [positionalTarget, targetOpt, versionOpt]
    .map((v) => v?.trim() ?? "")
    .filter((v) => v.length > 0);
  const unique = new Set(candidates);
  if (unique.size > 1) {
    throw new Error(
      `Conflicting update targets specified (${Array.from(unique).join(", ")}). Pass a single version or dist-tag.`,
    );
  }
  return candidates[0] ?? "latest";
}
