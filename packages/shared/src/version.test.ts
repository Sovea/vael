import { describe, expect, it } from "vitest";
import {
  compareSemver,
  DEFAULT_NPM_REGISTRY,
  isNewerVersion,
  isPrereleaseVersion,
  isProtocolCompatible,
  isValidUpdateVersionTarget,
  resolveEffectiveRegistry,
  selectLatestVersionFromDistTags,
} from "./version.js";

describe("version, registry precedence, and protocol compatibility", () => {
  it("compares semver versions accurately including prereleases", () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("1.2.0", "1.2.0")).toBe(0);
    expect(compareSemver("1.10.0", "1.2.0")).toBe(1);
    expect(compareSemver("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.1")).toBe(1);
    expect(isNewerVersion("0.4.0", "0.3.9")).toBe(true);
    expect(isNewerVersion("0.3.9", "0.4.0")).toBe(false);
    expect(isNewerVersion("0.4.0", "0.4.0")).toBe(false);
    expect(isNewerVersion("1.0.0", "1.0.0-rc.1")).toBe(true);
    expect(isPrereleaseVersion("0.1.0-alpha.0")).toBe(true);
    expect(isPrereleaseVersion("0.1.0")).toBe(false);
    expect(isPrereleaseVersion(null)).toBe(false);
  });

  it("tracks dist-tags.next for prerelease installs without affecting stable installs", () => {
    const tagsWithStagingLatest = {
      latest: "0.0.1-stage.0",
      next: "0.1.0-alpha.1",
    };
    // Stable users stay on latest
    expect(
      selectLatestVersionFromDistTags(tagsWithStagingLatest, { currentVersion: "0.1.0" }),
    ).toBe("0.0.1-stage.0");
    // Prerelease users track newer next builds
    expect(
      selectLatestVersionFromDistTags(tagsWithStagingLatest, { currentVersion: "0.1.0-alpha.0" }),
    ).toBe("0.1.0-alpha.1");
    // Prerelease users automatically graduate when a higher stable version ships on latest
    expect(
      selectLatestVersionFromDistTags(
        { latest: "0.1.0", next: "0.1.0-alpha.1" },
        { currentVersion: "0.1.0-alpha.0" },
      ),
    ).toBe("0.1.0");
  });

  it("validates update targets strictly to prevent argument injection", () => {
    expect(isValidUpdateVersionTarget("latest")).toBe(true);
    expect(isValidUpdateVersionTarget("next")).toBe(true);
    expect(isValidUpdateVersionTarget("0.4.0")).toBe(true);
    expect(isValidUpdateVersionTarget("v1.2.3-rc.1")).toBe(true);

    expect(isValidUpdateVersionTarget("")).toBe(false);
    expect(isValidUpdateVersionTarget("--registry=http://evil")).toBe(false);
    expect(isValidUpdateVersionTarget("0.4.0; rm -rf /")).toBe(false);
    expect(isValidUpdateVersionTarget("0.4.0 && whoami")).toBe(false);
    expect(isValidUpdateVersionTarget("../local")).toBe(false);
  });

  it("resolves effective registry: VAEL_UPDATE_REGISTRY > publishConfig.registry > public npm", () => {
    expect(resolveEffectiveRegistry()).toBe(DEFAULT_NPM_REGISTRY);
    expect(
      resolveEffectiveRegistry({
        publishConfigRegistry: "https://npm.internal.corp/repository/npm-all/",
      }),
    ).toBe("https://npm.internal.corp/repository/npm-all");
    expect(
      resolveEffectiveRegistry({
        envRegistry: "https://mirror.internal.corp/",
        publishConfigRegistry: "https://npm.internal.corp/",
      }),
    ).toBe("https://mirror.internal.corp");
    // Ignores non-http(s) URLs safely
    expect(
      resolveEffectiveRegistry({
        envRegistry: "file:///tmp/evil",
        publishConfigRegistry: "https://npm.internal.corp/",
      }),
    ).toBe("https://npm.internal.corp");
  });

  it("evaluates protocol compatibility ranges cleanly", () => {
    expect(
      isProtocolCompatible({
        localProtocol: 1,
        localMinProtocol: 1,
        peerProtocol: 1,
        peerMinProtocol: 1,
      }).compatible,
    ).toBe(true);

    expect(
      isProtocolCompatible({
        localProtocol: 2,
        localMinProtocol: 1,
        peerProtocol: 1,
        peerMinProtocol: 1,
      }).compatible,
    ).toBe(true);

    const tooOld = isProtocolCompatible({
      localProtocol: 2,
      localMinProtocol: 2,
      peerProtocol: 1,
      peerMinProtocol: 1,
    });
    expect(tooOld.compatible).toBe(false);
    expect(tooOld.reason).toMatch(/Update this machine/i);

    const hubTooOld = isProtocolCompatible({
      localProtocol: 1,
      localMinProtocol: 1,
      peerProtocol: 2,
      peerMinProtocol: 2,
    });
    expect(hubTooOld.compatible).toBe(false);
    expect(hubTooOld.reason).toMatch(/Update the hub/i);
  });
});
