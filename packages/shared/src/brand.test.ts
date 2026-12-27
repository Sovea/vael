import { describe, expect, it } from "vitest";
import {
  BRAND,
  DEFAULT_BRAND,
  daemonLaunchdLabel,
  daemonServiceName,
  defaultHubUrl,
  isReadOnlyMcpToolTitle,
  mcpToolName,
  nodeLaunchdLabel,
  nodeServiceName,
  readBrandEnv,
  resolveBrandConfig,
} from "./brand.js";

describe("brand configuration", () => {
  it("defaults to Vael identifiers and standard ports", () => {
    expect(DEFAULT_BRAND).toMatchObject({
      name: "Vael",
      description: "Task-centric AI engineering orchestrator.",
      cli: "vael",
      daemonBin: "vaeld",
      nodeBin: "vael-node",
      packageName: "@sovea/vael",
      publishRegistry: null,
      reverseDomain: "io.vael",
      dataDirName: ".vael",
      nodeDataDirName: ".vael-node",
      defaultHubPort: 7420,
      defaultNodePort: 7421,
      mcpServerName: "vael",
      mcpToolPrefix: "vael_",
      pairScheme: "vael-pair",
      tokenPrefix: "vael_tok_",
      envPrefix: "VAEL_",
      branchPrefix: "vael",
      iconsDir: null,
    });
    expect(BRAND.name.length).toBeGreaterThan(0);
    expect(BRAND.cli).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    expect(BRAND.mcpToolPrefix).toMatch(/^[a-z][a-z0-9_]{0,24}_$/);
    expect(daemonServiceName(DEFAULT_BRAND)).toBe("vaeld.service");
    expect(nodeServiceName(DEFAULT_BRAND)).toBe("vael-node.service");
    expect(daemonLaunchdLabel(DEFAULT_BRAND)).toBe("io.vael.daemon");
    expect(nodeLaunchdLabel(DEFAULT_BRAND)).toBe("io.vael.node");
    expect(defaultHubUrl(DEFAULT_BRAND)).toBe("http://127.0.0.1:7420");
  });

  it("derives all downstream identifiers cleanly from a single name override", () => {
    const custom = resolveBrandConfig({
      name: "Acme Forge",
      cli: "forge",
      packageName: "@acme/forge",
      publishRegistry: "https://npm.internal.acme.test/",
      defaultHubPort: 7520,
      defaultNodePort: 7521,
      iconsDir: "./brand-icons",
    });

    expect(custom).toMatchObject({
      name: "Acme Forge",
      cli: "forge",
      daemonBin: "forged",
      nodeBin: "forge-node",
      packageName: "@acme/forge",
      publishRegistry: "https://npm.internal.acme.test",
      reverseDomain: "io.forge",
      dataDirName: ".forge",
      nodeDataDirName: ".forge-node",
      defaultHubPort: 7520,
      defaultNodePort: 7521,
      mcpServerName: "forge",
      mcpToolPrefix: "forge_",
      pairScheme: "forge-pair",
      tokenPrefix: "forge_tok_",
      envPrefix: "FORGE_",
      branchPrefix: "forge",
      iconsDir: "./brand-icons",
    });
    expect(mcpToolName("mount_repo", custom)).toBe("forge_mount_repo");
    expect(daemonServiceName(custom)).toBe("forged.service");
    expect(nodeServiceName(custom)).toBe("forge-node.service");

    const derivedOnly = resolveBrandConfig({ name: "Forge" });
    expect(derivedOnly.cli).toBe("forge");
    expect(derivedOnly.packageName).toBe("forge");
  });

  it("matches read-only MCP tool titles for both active brand and legacy vael_ prefix", () => {
    const custom = resolveBrandConfig({ name: "Forge" });
    expect(isReadOnlyMcpToolTitle("forge_list_nodes", custom)).toBe(true);
    expect(isReadOnlyMcpToolTitle("forge_search_repos", custom)).toBe(true);
    expect(isReadOnlyMcpToolTitle("forge_get_run", custom)).toBe(true);
    expect(isReadOnlyMcpToolTitle("forge_read_task_history", custom)).toBe(true);
    expect(isReadOnlyMcpToolTitle("forge_mount_repo", custom)).toBe(false);
    expect(isReadOnlyMcpToolTitle("forge_spawn_run", custom)).toBe(false);
    expect(isReadOnlyMcpToolTitle("vael_list_nodes", custom)).toBe(true);
  });

  it("reads branded env vars first and falls back to VAEL_*", () => {
    const custom = resolveBrandConfig({ name: "Forge" });
    expect(readBrandEnv("PORT", { FORGE_PORT: "8080", VAEL_PORT: "7420" }, custom)).toBe("8080");
    expect(readBrandEnv("PORT", { VAEL_PORT: "7420" }, custom)).toBe("7420");
    expect(readBrandEnv("PORT", {}, custom)).toBeUndefined();
  });
});
