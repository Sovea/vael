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

  it("centralizes custom titlebar drag/no-drag rules in global.css", () => {
    const globalCss = readFileSync(path.join(webSrcDir, "styles/global.css"), "utf8");
    expect(globalCss).toContain('html[data-host-titlebar="custom"] [data-titlebar-drag="true"]');
    expect(globalCss).toContain("-webkit-app-region: drag;");
    expect(globalCss).toContain("-webkit-app-region: no-drag;");

    const cssModules = [
      "styles/layout.module.css",
      "styles/page-shell.module.css",
      "styles/composer.module.css",
      "styles/diff-inspector.module.css",
      "styles/settings-shell.module.css",
      "styles/auth-gate.module.css",
    ];
    for (const file of cssModules) {
      const css = readFileSync(path.join(webSrcDir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(css, `${file} must delegate drag regions to global.css`).not.toContain(
        "-webkit-app-region:",
      );
    }
  });

  it("wires data-titlebar-drag on every integrated top chrome surface", () => {
    const topChromeComponents = [
      "App.tsx",
      "components/PageShell.tsx",
      "components/TaskDetailView.tsx",
      "components/TaskInspectorDrawer.tsx",
      "components/SettingsSidebar.tsx",
      "components/SettingsView.tsx",
      "components/HubAuthGate.tsx",
    ];
    for (const file of topChromeComponents) {
      const source = readFileSync(path.join(webSrcDir, file), "utf8");
      expect(source, `${file} must declare data-titlebar-drag="true"`).toContain(
        'data-titlebar-drag="true"',
      );
    }
    const pageShellCss = readFileSync(path.join(webSrcDir, "styles/page-shell.module.css"), "utf8");
    expect(pageShellCss).toContain(':global(html[data-host-titlebar="custom"]) .stageTopBar');
    expect(pageShellCss).toContain(':global(html[data-host-titlebar="custom"]) .stageTopBarAnchor');
  });

  it("keeps workspace banners in a floating dock below the 44px custom titlebar band", () => {
    const shellTsx = readFileSync(path.join(webSrcDir, "components/WorkspaceShell.tsx"), "utf8");
    expect(shellTsx).toContain("layout.bannerDock");
    expect(shellTsx).not.toContain("data-has-top-banner");

    const layoutCss = readFileSync(path.join(webSrcDir, "styles/layout.module.css"), "utf8");
    expect(layoutCss).toContain(".bannerDock");
    expect(layoutCss).toContain("top: calc(var(--safe-top) + 52px);");
    expect(layoutCss).toContain("pointer-events: none;");
    expect(layoutCss).not.toContain(".draftTopBar");
  });

  it("keeps .railInner free of container-type so sidebar titlebar drag regions remain interactive in Chromium", () => {
    const layoutCss = readFileSync(path.join(webSrcDir, "styles/layout.module.css"), "utf8");
    const railInnerBlock = layoutCss.match(/\.railInner\s*\{[^}]*\}/)?.[0] ?? "";
    expect(railInnerBlock).not.toBe("");
    expect(railInnerBlock).not.toContain("container-type:");
    expect(railInnerBlock).not.toContain("contain:");
  });
});
