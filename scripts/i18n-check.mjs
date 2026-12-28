#!/usr/bin/env node
/**
 * Vael i18n governance & CI verification tool.
 *
 * Checks:
 *   1. All target locale JSON files match canonical `en` namespaces & keys (no missing/extra keys).
 *   2. Every message parses cleanly as ICU MessageFormat.
 *   3. Exact variable & rich-text tag parity between `en` and every target locale.
 *   4. Alphabetical key ordering across all catalogs (or auto-sorts with `--sort`).
 *   5. Optional `--export-en-json <dir>` to export standard JSON files for external TMS tools.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const i18nDistIndex = path.join(repoRoot, "packages/i18n/dist/index.js");
const localesDir = path.join(repoRoot, "packages/i18n/src/locales");

const args = new Set(process.argv.slice(2));
const shouldSort = args.has("--sort");
const exportIdx = process.argv.indexOf("--export-en-json");
const exportDir = exportIdx !== -1 ? process.argv[exportIdx + 1] : null;

if (!existsSync(i18nDistIndex)) {
  console.error("[i18n:check] Missing packages/i18n/dist/index.js. Run `pnpm build:core` first.");
  process.exit(1);
}

const { enNamespaces, extractIcuSignature } = await import(pathToFileURL(i18nDistIndex).href);

const failures = [];
let totalKeys = 0;
let checkedLocales = 0;

const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// 1. Validate canonical English source
for (const [ns, entries] of Object.entries(enNamespaces)) {
  const keys = Object.keys(entries);
  totalKeys += keys.length;
  const sorted = [...keys].sort(compareKeys);
  if (JSON.stringify(keys) !== JSON.stringify(sorted)) {
    failures.push(`en/${ns}.ts: keys are not sorted alphabetically`);
  }
  for (const [key, pattern] of Object.entries(entries)) {
    try {
      extractIcuSignature(pattern);
    } catch (err) {
      failures.push(`en/${ns}.${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// Optional TMS export of canonical English catalogs as JSON
if (exportDir) {
  const resolvedOut = path.resolve(repoRoot, exportDir);
  mkdirSync(resolvedOut, { recursive: true });
  for (const [ns, entries] of Object.entries(enNamespaces)) {
    const sortedObj = Object.fromEntries(
      Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(
      path.join(resolvedOut, `${ns}.json`),
      `${JSON.stringify(sortedObj, null, 2)}\n`,
      "utf8",
    );
  }
  console.log(`[i18n] Exported canonical en JSON catalogs to ${resolvedOut}`);
}

// 2. Validate every non-en locale directory under packages/i18n/src/locales/
const localeDirs = readdirSync(localesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== "en")
  .map((entry) => entry.name)
  .sort();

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
        failures.push(`${locale}/${ns}.json: keys are not sorted alphabetically (run with --sort)`);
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
