#!/usr/bin/env node
/**
 * Vael i18n governance & CI verification tool (executed directly against TypeScript source via `tsx`).
 *
 * Checks:
 *   1. All target locale JSON files match canonical `en` namespaces & keys (no missing/extra keys).
 *   2. Every message parses cleanly as ICU MessageFormat.
 *   3. Exact variable & rich-text XML tag parity between `en` and every target locale.
 *   4. Strict ASCII alphabetical key ordering across all catalogs (auto-sorts JSON with `--sort`).
 *   5. Brand parameterization hygiene: no hardcoded `Vael` brand strings in catalogs (use `{brand}`).
 *   6. Locale registry consistency across `locales.ts`, `loader.ts`, `sync.ts`, `web.ts`, `desktop-renderer.ts`.
 *   7. Unused / dead key detection across all workspace source files (with explicit dynamic-key allowlist).
 *   8. Optional `--export-en-json <dir>` to export standard JSON files for external TMS tools.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractIcuSignature } from "../packages/i18n/src/icu.ts";
import { enNamespaces } from "../packages/i18n/src/locales/en/index.ts";
import { SUPPORTED_LOCALES } from "../packages/i18n/src/locales.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(repoRoot, "packages/i18n/src/locales");

const args = new Set(process.argv.slice(2));
const shouldSort = args.has("--sort");
const skipUnused = args.has("--skip-unused");
const exportIdx = process.argv.indexOf("--export-en-json");
const exportDir = exportIdx !== -1 ? process.argv[exportIdx + 1] : null;

const failures = [];
let totalKeys = 0;
let checkedLocales = 0;

const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Hardcoded brand word check: forbids standalone "Vael" (case-sensitive) in catalog text.
// File extensions like `.vael-hub` or lowercase CLI identifiers are handled separately via `{cli}` / `{daemonBin}` / `{nodeBin}`.
const BRAND_LEAK_RE = /\bVael\b/;

/**
 * Dynamic key prefixes constructed at runtime (e.g. `tDynamic(\`errors.code.${code}\`)`).
 * Every key outside these explicit dynamic families must be referenced statically in source.
 */
const DYNAMIC_KEY_PREFIXES = [
  "settings.directory.",
  "settings.nav.",
  "errors.code.",
  "tasks.liveActivity.verb.",
];

// 1. Validate canonical English source
for (const [ns, entries] of Object.entries(enNamespaces)) {
  const keys = Object.keys(entries);
  totalKeys += keys.length;
  const sorted = [...keys].sort(compareKeys);
  if (JSON.stringify(keys) !== JSON.stringify(sorted)) {
    failures.push(`en/${ns}.ts: keys are not sorted alphabetically (ASCII order)`);
  }
  for (const [key, pattern] of Object.entries(entries)) {
    if (BRAND_LEAK_RE.test(pattern)) {
      failures.push(`en/${ns}.${key}: hardcoded brand name "Vael" — use "{brand}" instead`);
    }
    try {
      extractIcuSignature(pattern);
    } catch (err) {
      failures.push(`en/${ns}.${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// Optional TMS export of canonical English catalogs as JSON (using consistent ASCII key order)
if (exportDir) {
  const resolvedOut = path.resolve(repoRoot, exportDir);
  mkdirSync(resolvedOut, { recursive: true });
  for (const [ns, entries] of Object.entries(enNamespaces)) {
    const sortedObj = Object.fromEntries(
      Object.entries(entries).sort(([a], [b]) => compareKeys(a, b)),
    );
    writeFileSync(
      path.join(resolvedOut, `${ns}.json`),
      `${JSON.stringify(sortedObj, null, 2)}\n`,
      "utf8",
    );
  }
  console.log(`[i18n] Exported canonical en JSON catalogs to ${resolvedOut}`);
}

// 2. Validate locale registry consistency across filesystem & loaders
const localeDirs = readdirSync(localesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "en")
  .map((entry) => entry.name)
  .sort(compareKeys);

const supportedTargetLocales = SUPPORTED_LOCALES.map((entry) => entry.id)
  .filter((id) => id !== "en")
  .sort(compareKeys);

if (JSON.stringify(localeDirs) !== JSON.stringify(supportedTargetLocales)) {
  failures.push(
    `Locale registry mismatch: directories=[${localeDirs.join(", ")}] vs SUPPORTED_LOCALES=[${supportedTargetLocales.join(", ")}]`,
  );
}

const loaderFiles = [
  "packages/i18n/src/loader.ts",
  "packages/i18n/src/sync.ts",
  "packages/i18n/src/web.ts",
  "packages/i18n/src/desktop-renderer.ts",
];
for (const relLoader of loaderFiles) {
  const content = readFileSync(path.join(repoRoot, relLoader), "utf8");
  for (const locale of supportedTargetLocales) {
    if (!content.includes(`"${locale}"`)) {
      failures.push(`${relLoader}: missing loader registration for supported locale "${locale}"`);
    }
  }
}

// 3. Validate every non-en locale directory under packages/i18n/src/locales/
for (const locale of localeDirs) {
  checkedLocales += 1;
  const dirPath = path.join(localesDir, locale);

  for (const [ns, enEntries] of Object.entries(enNamespaces)) {
    const jsonPath = path.join(dirPath, `${ns}.json`);
    if (!existsSync(jsonPath)) {
      failures.push(`${locale}/${ns}.json: missing namespace file`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    } catch (err) {
      failures.push(
        `${locale}/${ns}.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      failures.push(`${locale}/${ns}.json: root must be a JSON object`);
      continue;
    }

    const keys = Object.keys(parsed);
    const sortedKeys = [...keys].sort(compareKeys);
    if (JSON.stringify(keys) !== JSON.stringify(sortedKeys)) {
      if (shouldSort) {
        const sortedObj = Object.fromEntries(sortedKeys.map((k) => [k, parsed[k]]));
        writeFileSync(jsonPath, `${JSON.stringify(sortedObj, null, 2)}\n`, "utf8");
        console.log(`[i18n:sort] Sorted ${locale}/${ns}.json`);
      } else {
        failures.push(
          `${locale}/${ns}.json: keys are not sorted alphabetically (run pnpm i18n:sort)`,
        );
      }
    }

    const enKeys = Object.keys(enEntries);
    for (const key of enKeys) {
      if (!(key in parsed)) {
        failures.push(`${locale}/${ns}.json: missing key "${key}"`);
        continue;
      }
      const value = parsed[key];
      if (typeof value !== "string" || value.trim().length === 0) {
        failures.push(`${locale}/${ns}.json: key "${key}" must be a non-empty string`);
        continue;
      }
      if (BRAND_LEAK_RE.test(value)) {
        failures.push(
          `${locale}/${ns}.${key}: hardcoded brand name "Vael" — use "{brand}" instead`,
        );
      }

      try {
        const enSig = extractIcuSignature(enEntries[key]);
        const targetSig = extractIcuSignature(value);
        const enVars = [...enSig.variables].sort().join(",");
        const targetVars = [...targetSig.variables].sort().join(",");
        if (enVars !== targetVars) {
          failures.push(
            `${locale}/${ns}.${key}: variable mismatch (en=[${enVars}] vs ${locale}=[${targetVars}])`,
          );
        }
        const enTags = [...enSig.tags].sort().join(",");
        const targetTags = [...targetSig.tags].sort().join(",");
        if (enTags !== targetTags) {
          failures.push(
            `${locale}/${ns}.${key}: tag mismatch (en=[${enTags}] vs ${locale}=[${targetTags}])`,
          );
        }
      } catch (err) {
        failures.push(
          `${locale}/${ns}.${key}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const key of keys) {
      if (!(key in enEntries)) {
        failures.push(`${locale}/${ns}.json: extra/unknown key "${key}"`);
      }
    }
  }
}

// 4. Dead-key check across all runtime source directories
function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (
      (full.endsWith(".ts") || full.endsWith(".tsx")) &&
      !full.endsWith(".test.ts") &&
      !full.endsWith(".test.tsx") &&
      !full.includes(
        `${path.sep}packages${path.sep}i18n${path.sep}src${path.sep}locales${path.sep}`,
      )
    ) {
      out.push(full);
    }
  }
  return out;
}

if (!skipUnused) {
  const sourceRoots = [
    path.join(repoRoot, "packages/web/src"),
    path.join(repoRoot, "packages/daemon/src"),
    path.join(repoRoot, "packages/cli/src"),
    path.join(repoRoot, "packages/shared/src"),
    path.join(repoRoot, "packages/node/src"),
    path.join(repoRoot, "packages/i18n/src"),
    path.join(repoRoot, "apps/desktop/src"),
  ];
  const corpus = sourceRoots
    .flatMap((dir) => walkSourceFiles(dir))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");

  for (const [ns, entries] of Object.entries(enNamespaces)) {
    for (const key of Object.keys(entries)) {
      const fullKey = `${ns}.${key}`;
      if (DYNAMIC_KEY_PREFIXES.some((prefix) => fullKey.startsWith(prefix))) {
        continue;
      }
      if (!corpus.includes(`"${fullKey}"`) && !corpus.includes(`'${fullKey}'`)) {
        failures.push(`Unused i18n key "${fullKey}" (not referenced in any runtime source file)`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error(`[i18n:check] FAILED with ${failures.length} issue(s):`);
  for (const item of failures) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

console.log(
  `[i18n:check] OK — validated ${totalKeys} keys across en + ${checkedLocales} target locale(s) (${localeDirs.join(", ")}).`,
);
