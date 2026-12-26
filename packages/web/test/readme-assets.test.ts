import { DEFAULT_BRAND, resolveBrandConfig } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  parseGitHubRepoSlug,
  resolveReadmeAssetPlan,
  rewriteReadmeAssets,
} from "../../../scripts/readme-assets.mjs";

const SAMPLE_README = `<p align="center">
  <img src="packages/web/public/icons/icon-512.png" width="96" height="96" alt="Vael icon" />
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/topology-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/topology-light.svg 1x, docs/assets/topology-light.svg 2x" />
  <img src="docs/assets/topology-dark.svg" width="880" alt="Topology" />
</picture>

![External](https://example.com/keep.png)
![Inline](./docs/assets/extra.svg)
`;

describe("readme-assets packaging helpers", () => {
  it("parses SSH and HTTPS GitHub remote URLs", () => {
    expect(parseGitHubRepoSlug("git@github.com:Sovea/Vael.git")).toBe("Sovea/Vael");
    expect(parseGitHubRepoSlug("https://github.com/Sovea/Vael.git")).toBe("Sovea/Vael");
    expect(parseGitHubRepoSlug("https://github.com/Sovea/Vael/")).toBe("Sovea/Vael");
    expect(parseGitHubRepoSlug("ssh://git@github.com/Sovea/Vael.git")).toBe("Sovea/Vael");
    expect(parseGitHubRepoSlug("https://gitlab.internal.example/team/vael.git")).toBeNull();
  });

  it("rewrites README image paths to GitHub raw URLs for default public npm packages", () => {
    const plan = resolveReadmeAssetPlan({
      brand: DEFAULT_BRAND,
      publishRegistry: null,
      env: {},
      originUrl: "git@github.com:Sovea/Vael.git",
      hasDocsAssets: true,
    });

    expect(plan).toEqual({
      mode: "github-raw",
      baseUrl: "https://raw.githubusercontent.com/Sovea/Vael/main",
      includeDocsAssets: false,
    });

    const rewritten = rewriteReadmeAssets(SAMPLE_README, plan);
    expect(rewritten).toContain(
      'src="https://raw.githubusercontent.com/Sovea/Vael/main/packages/web/public/icons/icon-512.png"',
    );
    expect(rewritten).toContain(
      'srcset="https://raw.githubusercontent.com/Sovea/Vael/main/docs/assets/topology-dark.svg"',
    );
    expect(rewritten).toContain(
      'srcset="https://raw.githubusercontent.com/Sovea/Vael/main/docs/assets/topology-light.svg 1x, https://raw.githubusercontent.com/Sovea/Vael/main/docs/assets/topology-light.svg 2x"',
    );
    expect(rewritten).toContain(
      "![Inline](https://raw.githubusercontent.com/Sovea/Vael/main/docs/assets/extra.svg)",
    );
    expect(rewritten).toContain("![External](https://example.com/keep.png)");
  });

  it("respects explicit VAEL_README_ASSET_BASE_URL overrides", () => {
    const plan = resolveReadmeAssetPlan({
      brand: resolveBrandConfig({ name: "Acme Forge", iconsDir: "./brand-icons" }),
      publishRegistry: "https://npm.internal.acme.example/",
      env: { VAEL_README_ASSET_BASE_URL: "https://assets.acme.example/forge/" },
      originUrl: "git@github.com:Sovea/Vael.git",
      hasDocsAssets: true,
    });

    expect(plan).toEqual({
      mode: "base-url",
      baseUrl: "https://assets.acme.example/forge",
      includeDocsAssets: false,
    });

    const rewritten = rewriteReadmeAssets(SAMPLE_README, plan);
    expect(rewritten).toContain(
      'src="https://assets.acme.example/forge/packages/web/public/icons/icon-512.png"',
    );
  });

  it("stages local assets and maps public icons to web/icons for private or custom-branded packages", () => {
    const plan = resolveReadmeAssetPlan({
      brand: resolveBrandConfig({ name: "Acme Forge", iconsDir: "./brand-icons" }),
      publishRegistry: "https://npm.internal.acme.example/",
      env: {},
      originUrl: "git@github.com:Sovea/Vael.git",
      hasDocsAssets: true,
    });

    expect(plan).toEqual({
      mode: "staged-local",
      baseUrl: null,
      includeDocsAssets: true,
    });

    const rewritten = rewriteReadmeAssets(SAMPLE_README, plan);
    expect(rewritten).toContain('src="web/icons/icon-512.png"');
    expect(rewritten).toContain('srcset="docs/assets/topology-dark.svg"');
    expect(rewritten).toContain('src="docs/assets/topology-dark.svg"');
    expect(rewritten).toContain("![Inline](docs/assets/extra.svg)");
    expect(rewritten).not.toContain("raw.githubusercontent.com");
  });
});
