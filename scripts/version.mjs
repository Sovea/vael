#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const VERSION_MANIFEST_PATHS = [
  "package.json",
  "packages/shared/package.json",
  "packages/i18n/package.json",
  "packages/node/package.json",
  "packages/mcp/package.json",
  "packages/daemon/package.json",
  "packages/bot/package.json",
  "packages/cli/package.json",
  "packages/web/package.json",
  "apps/desktop/package.json",
];

const STABLE_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const PRERELEASE_SEGMENT_RE = /^[0-9A-Za-z-]+$/;

export function isValidSemver(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;

  const dashIndex = trimmed.indexOf("-");
  const base = dashIndex === -1 ? trimmed : trimmed.slice(0, dashIndex);
  if (!STABLE_SEMVER_RE.test(base)) return false;

  if (dashIndex === -1) return true;

  const prerelease = trimmed.slice(dashIndex + 1);
  if (!prerelease) return false;

  for (const identifier of prerelease.split(".")) {
    if (!PRERELEASE_SEGMENT_RE.test(identifier)) return false;
    if (/^[0-9]+$/.test(identifier) && identifier.length > 1 && identifier.startsWith("0")) {
      return false;
    }
  }
  return true;
}

export function readManifestVersions(rootDir = repoRoot) {
  return VERSION_MANIFEST_PATHS.map((relPath) => {
    const absPath = path.join(rootDir, relPath);
    const parsed = JSON.parse(readFileSync(absPath, "utf8"));
    return {
      relPath,
      absPath,
      version: typeof parsed.version === "string" ? parsed.version : null,
    };
  });
}

export function checkVersions({
  rootDir = repoRoot,
  expectVersion = null,
  notEqualVersion = null,
} = {}) {
  const entries = readManifestVersions(rootDir);
  const rootEntry = entries[0];
  if (!rootEntry?.version || !isValidSemver(rootEntry.version)) {
    throw new Error(
      `Root package.json has missing or invalid SemVer version: ${JSON.stringify(rootEntry?.version)}`,
    );
  }

  const mismatches = [];
  for (const entry of entries) {
    if (!entry.version || !isValidSemver(entry.version)) {
      mismatches.push(`${entry.relPath} has invalid version ${JSON.stringify(entry.version)}`);
    } else if (entry.version !== rootEntry.version) {
      mismatches.push(`${entry.relPath} (${entry.version}) != package.json (${rootEntry.version})`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Workspace version mismatch detected:\n  - ${mismatches.join("\n  - ")}\nRun 'pnpm version:set ${rootEntry.version}' to synchronize all manifests.`,
    );
  }

  if (expectVersion !== null && rootEntry.version !== expectVersion) {
    throw new Error(
      `Expected committed version ${expectVersion}, but found ${rootEntry.version}. Run 'pnpm version:set ${expectVersion}' and commit before releasing.`,
    );
  }

  if (notEqualVersion !== null && rootEntry.version === notEqualVersion) {
    throw new Error(
      `Prerelease version ${notEqualVersion} must not be committed to the source branch.`,
    );
  }

  return rootEntry.version;
}

export function setVersions(nextVersion, { rootDir = repoRoot } = {}) {
  if (!isValidSemver(nextVersion)) {
    throw new Error(`Invalid SemVer version: ${JSON.stringify(nextVersion)}`);
  }

  const updated = [];
  for (const relPath of VERSION_MANIFEST_PATHS) {
    const absPath = path.join(rootDir, relPath);
    const raw = readFileSync(absPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.version !== "string") {
      throw new Error(`Manifest ${relPath} does not declare a top-level "version" string field.`);
    }
    if (parsed.version === nextVersion) continue;

    // Replace the top-level version field in place to preserve exact JSON formatting.
    const replaced = raw.replace(
      /^(\s*"version"\s*:\s*)"[^"]*"/m,
      `$1${JSON.stringify(nextVersion)}`,
    );
    if (replaced === raw) {
      throw new Error(`Failed to update "version" in ${relPath}`);
    }
    const verified = JSON.parse(replaced);
    if (verified.version !== nextVersion) {
      throw new Error(`Verification failed after updating ${relPath}`);
    }
    writeFileSync(absPath, replaced, "utf8");
    updated.push(relPath);
  }

  return updated;
}

function usage() {
  console.error("Usage:");
  console.error("  node scripts/version.mjs check [--expect <semver>] [--not-equal <semver>]");
  console.error("  node scripts/version.mjs set <semver>");
}

function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === "check") {
    let expectVersion = null;
    let notEqualVersion = null;
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--expect" && args[i + 1]) {
        expectVersion = args[i + 1];
        i += 1;
      } else if (arg === "--not-equal" && args[i + 1]) {
        notEqualVersion = args[i + 1];
        i += 1;
      } else {
        throw new Error(`Unknown option for 'check': ${arg}`);
      }
    }
    const version = checkVersions({ expectVersion, notEqualVersion });
    console.log(
      `[version] Verified ${VERSION_MANIFEST_PATHS.length} manifests are synchronized at v${version}.`,
    );
    return;
  }

  if (command === "set") {
    const nextVersion = args[1];
    if (!nextVersion) {
      usage();
      process.exit(1);
    }
    const updated = setVersions(nextVersion);
    if (updated.length === 0) {
      console.log(
        `[version] All ${VERSION_MANIFEST_PATHS.length} manifests are already at v${nextVersion}.`,
      );
    } else {
      console.log(`[version] Updated ${updated.length} manifest(s) to v${nextVersion}:`);
      for (const relPath of updated) {
        console.log(`  - ${relPath}`);
      }
    }
    return;
  }

  usage();
  process.exit(1);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`[version] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
