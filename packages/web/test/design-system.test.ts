import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, "../src");
const componentsDir = path.join(webSrcDir, "components");
const tokensCssPath = path.join(webSrcDir, "styles/tokens.css");

function collectFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("Vael Design System guardrails", () => {
  it("forbids raw native <select> elements in business components (use src/ui/Select)", () => {
    const files = collectFiles(componentsDir, [".tsx", ".ts"]);
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (/<select[\s>]/.test(content)) {
        offenders.push(path.relative(webSrcDir, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("forbids raw or hand-rolled switches in business components (use src/ui/Switch)", () => {
    const files = collectFiles(componentsDir, [".tsx", ".ts"]);
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (
        /from\s+["']@base-ui\/react\/switch["']/.test(content) ||
        /role\s*=\s*["']switch["']/.test(content)
      ) {
        offenders.push(path.relative(webSrcDir, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("forbids raw native checkboxes in business components (use src/ui/Checkbox)", () => {
    const files = collectFiles(componentsDir, [".tsx", ".ts"]);
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (
        /type\s*=\s*["']checkbox["']/.test(content) ||
        /from\s+["']@base-ui\/react\/checkbox["']/.test(content)
      ) {
        offenders.push(path.relative(webSrcDir, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("defines unified interaction-state semantic tokens for both dark and light themes", () => {
    const css = readFileSync(tokensCssPath, "utf8");
    for (const token of [
      "--border-focus",
      "--shadow-focus-field",
      "--surface-selected-bg",
      "--surface-selected-border",
      "--surface-selected-shadow",
      "--backdrop-overlay",
      "--motion-fast",
      "--motion-normal",
    ]) {
      const matches = css.match(new RegExp(`${token}\\s*:`, "g")) ?? [];
      expect(
        matches.length,
        `expected ${token} in both dark and light themes`,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  it("reserves Window Controls Overlay safe insets on expanded fullscreen file previews", () => {
    const previewCss = readFileSync(path.join(webSrcDir, "styles/file-preview.module.css"), "utf8");
    expect(previewCss).toMatch(/data-window-controls-overlay="true"/);
    expect(previewCss).toContain("--wco-right");
    expect(previewCss).toContain("--wco-left");
    expect(previewCss).toContain("--wco-height");
    expect(previewCss).toMatch(/app-region:\s*drag/);
    expect(previewCss).toMatch(/app-region:\s*no-drag/);
  });
});
