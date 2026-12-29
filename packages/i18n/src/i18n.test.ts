import { resolveBrandConfig } from "@vael/shared";
import { describe, expect, expectTypeOf, it } from "vitest";
import { desktopRendererEnMessages, loadDesktopRendererLocaleCatalog } from "./desktop-renderer.js";
import {
  createFormatters,
  createTranslator,
  enMessages,
  enNamespaces,
  extractIcuSignature,
  formatBytes,
  formatCompactElapsedDuration,
  formatCompactRelativeTime,
  formatIcuToParts,
  formatIcuToString,
  IcuSyntaxError,
  loadLocaleCatalog,
  matchSupportedLocale,
  normalizeLocaleTag,
  PSEUDO_LOCALE,
  pseudoLocalizePattern,
  resolveLocale,
  resolveNodeLocale,
} from "./index.js";
import { zhCnNamespaces } from "./locales/zh-CN/index.js";
import { createSyncTranslator } from "./sync.js";
import type { IcuParamNames, IcuTagNames, RequiredParamNames } from "./types.js";
import { loadWebLocaleCatalog, webEnMessages } from "./web.js";

describe("@vael/i18n ICU MessageFormat engine", () => {
  it("interpolates variables and escapes apostrophes", () => {
    expect(
      formatIcuToString("Hello {name}, welcome to {brand}!", "en", {
        name: "Ada",
        brand: "Vael",
      }),
    ).toBe("Hello Ada, welcome to Vael!");

    expect(formatIcuToString("Don''t touch '{literal}'", "en", {})).toBe("Don't touch {literal}");
  });

  it("handles cardinal and ordinal plurals with exact matches and offset", () => {
    const pattern = "{count, plural, =0 {No devices} one {# device} other {# devices}}";
    expect(formatIcuToString(pattern, "en", { count: 0 })).toBe("No devices");
    expect(formatIcuToString(pattern, "en", { count: 1 })).toBe("1 device");
    expect(formatIcuToString(pattern, "en", { count: 5 })).toBe("5 devices");

    const offsetPattern =
      "{count, plural, offset:1 =0 {Nobody} =1 {Just you} one {You and # other} other {You and # others}}";
    expect(formatIcuToString(offsetPattern, "en", { count: 0 })).toBe("Nobody");
    expect(formatIcuToString(offsetPattern, "en", { count: 1 })).toBe("Just you");
    expect(formatIcuToString(offsetPattern, "en", { count: 2 })).toBe("You and 1 other");
    expect(formatIcuToString(offsetPattern, "en", { count: 4 })).toBe("You and 3 others");

    const ordinal = "{rank, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}";
    expect(formatIcuToString(ordinal, "en", { rank: 1 })).toBe("1st");
    expect(formatIcuToString(ordinal, "en", { rank: 2 })).toBe("2nd");
    expect(formatIcuToString(ordinal, "en", { rank: 3 })).toBe("3rd");
    expect(formatIcuToString(ordinal, "en", { rank: 4 })).toBe("4th");
  });

  it("handles select branching and number formatting", () => {
    const select = "{role, select, lead {Lead} worker {Worker} other {Agent}}";
    expect(formatIcuToString(select, "en", { role: "lead" })).toBe("Lead");
    expect(formatIcuToString(select, "en", { role: "unknown" })).toBe("Agent");

    expect(formatIcuToString("{n, number} lines", "en", { n: 12345 })).toBe("12,345 lines");
  });

  it("renders rich-text XML tags safely into structured parts", () => {
    const parts = formatIcuToParts(
      "Enable TLS on <code>{daemonBin}</code> under <strong>System</strong>.",
      "en",
      { daemonBin: "vaeld" },
      (tag, children, key) => ({ tag, children, key }),
    );
    expect(parts).toEqual([
      "Enable TLS on ",
      { tag: "code", children: ["vaeld"], key: 0 },
      " under ",
      { tag: "strong", children: ["System"], key: 1 },
      ".",
    ]);
  });

  it("rejects malformed ICU syntax", () => {
    expect(() => extractIcuSignature("Unclosed {name")).toThrow(IcuSyntaxError);
    expect(() => extractIcuSignature("Unmatched } brace")).toThrow(IcuSyntaxError);
    expect(() => extractIcuSignature("{count, plural, one {# item}}")).toThrow(IcuSyntaxError);
    expect(() => extractIcuSignature("Broken <code>tag")).toThrow(IcuSyntaxError);
    expect(() => extractIcuSignature("Mismatched <code>tag</strong>")).toThrow(IcuSyntaxError);
  });

  it("pseudo-localizes literals while preserving placeholders and tags", () => {
    const out = pseudoLocalizePattern(
      "Enable TLS on <code>{daemonBin}</code> for {count, plural, one {# device} other {# devices}}.",
    );
    expect(out.startsWith("[")).toBe(true);
    expect(out.endsWith("]")).toBe(true);
    expect(out).toContain("<code>{daemonBin}</code>");
    const sig = extractIcuSignature(out);
    expect([...sig.variables].sort()).toEqual(["count", "daemonBin"]);
    expect([...sig.tags]).toEqual(["code"]);
  });
});

describe("@vael/i18n locale resolution & formatters", () => {
  it("normalizes BCP 47 and POSIX locale tags", () => {
    expect(normalizeLocaleTag("zh_CN.UTF-8")).toBe("zh-CN");
    expect(normalizeLocaleTag("en_US@euro")).toBe("en-US");
    expect(normalizeLocaleTag("POSIX")).toBe("");
    expect(matchSupportedLocale("zh-Hans-SG")).toBe("zh-CN");
    expect(matchSupportedLocale("zh-TW")).toBe("zh-CN");
    expect(matchSupportedLocale("en-GB")).toBe("en");
    expect(matchSupportedLocale("fr-FR")).toBeNull();
  });

  it("resolves preference and Node env variables cleanly", () => {
    expect(resolveLocale("zh-CN", ["en-US"])).toBe("zh-CN");
    expect(resolveLocale("system", ["fr-FR", "zh-Hans-CN"])).toBe("zh-CN");
    expect(resolveLocale("system", ["de-DE"])).toBe("en");
    expect(resolveLocale(PSEUDO_LOCALE, ["zh-CN"])).toBe(PSEUDO_LOCALE);

    expect(resolveNodeLocale({ VAEL_LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(resolveNodeLocale({ LC_ALL: "en_US.UTF-8" })).toBe("en");
  });

  it("formats compact relative times, durations, and bytes per locale", () => {
    const now = 1_700_000_000_000;
    expect(formatCompactRelativeTime(now - 10_000, "en", now)).toBe("now");
    expect(formatCompactRelativeTime(now - 10_000, "zh-CN", now)).toBe("刚刚");
    expect(formatCompactRelativeTime(now - 5 * 60_000, "en", now)).toBe("5m");
    expect(formatCompactRelativeTime(now - 5 * 60_000, "zh-CN", now)).toBe("5分钟");

    expect(formatCompactElapsedDuration(now - 128_000, "en", now)).toBe("2m 08s");
    expect(formatCompactElapsedDuration(now - 128_000, "zh-CN", now)).toBe("2分08秒");

    expect(formatBytes(1536, "en")).toBe("1.5 KB");
    expect(createFormatters("zh-CN").number(1024)).toBe("1,024");
  });

  it("injects brand defaults automatically and supports custom rebrands", async () => {
    const customBrand = resolveBrandConfig({ name: "Forge" });
    const zhCatalog = await loadLocaleCatalog("zh-CN");
    const tr = createTranslator({
      locale: "zh-CN",
      messages: zhCatalog,
      fallbackMessages: enMessages,
      brand: customBrand,
    });
    expect(tr.t("common.boot.starting")).toBe("正在启动 Forge…");
    expect(tr.t("push.test.title")).toBe("Forge — 推送通知已启用");

    const syncTr = createSyncTranslator("zh-CN", customBrand);
    expect(syncTr.t("desktop.tray.openApp")).toBe("打开 Forge");
  });

  it("infers ICU parameter names and rich-text tags accurately at compile time", () => {
    expectTypeOf<IcuParamNames<"Hello {name}">>().toEqualTypeOf<"name">();
    expectTypeOf<
      IcuParamNames<"{count, plural, one {Yes} other {{author} said No}}">
    >().toEqualTypeOf<"count" | "author">();
    expectTypeOf<RequiredParamNames<"Starting {brand}…">>().toEqualTypeOf<never>();
    expectTypeOf<
      RequiredParamNames<"Enable TLS on {daemonBin} for {count} nodes">
    >().toEqualTypeOf<"count">();
    expectTypeOf<
      IcuTagNames<"Enable TLS on <mono>{daemonBin}</mono> under <strong>System</strong>.">
    >().toEqualTypeOf<"mono" | "strong">();
    expectTypeOf<IcuTagNames<"Escaped '<'path'>' and <code>ok</code>">>().toEqualTypeOf<"code">();
    expectTypeOf<IcuTagNames<"Plain text with a < b">>().toEqualTypeOf<never>();
  });

  it("splits surface-scoped catalogs cleanly for web and desktop renderer", async () => {
    expect("tasks.sidebar.newTask" in webEnMessages).toBe(true);
    expect("cli.option.lang" in webEnMessages).toBe(false);
    expect("desktop.tray.openApp" in webEnMessages).toBe(false);

    const zhWeb = await loadWebLocaleCatalog("zh-CN");
    expect("tasks.sidebar.newTask" in zhWeb).toBe(true);
    expect("cli.option.lang" in zhWeb).toBe(false);
    expect("desktop.tray.openApp" in zhWeb).toBe(false);

    expect("desktop.tray.openApp" in desktopRendererEnMessages).toBe(true);
    expect("common.actions.save" in desktopRendererEnMessages).toBe(true);
    expect("tasks.sidebar.newTask" in desktopRendererEnMessages).toBe(false);

    const zhDesktop = await loadDesktopRendererLocaleCatalog("zh-CN");
    expect("desktop.tray.openApp" in zhDesktop).toBe(true);
    expect("tasks.sidebar.newTask" in zhDesktop).toBe(false);
  });
});

describe("@vael/i18n catalog integrity", () => {
  const TARGET_LOCALES: ReadonlyArray<{
    readonly locale: string;
    readonly namespaces: Readonly<Record<string, Readonly<Record<string, string>>>>;
  }> = [{ locale: "zh-CN", namespaces: zhCnNamespaces }];

  const compareKeys = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  it("keeps every en key valid ICU and sorted alphabetically", () => {
    for (const [ns, entries] of Object.entries(enNamespaces)) {
      const keys = Object.keys(entries);
      const sorted = [...keys].sort(compareKeys);
      expect(keys, `Namespace en/${ns} keys must be sorted alphabetically`).toEqual(sorted);
      for (const [key, pattern] of Object.entries(entries)) {
        expect(() => extractIcuSignature(pattern), `Invalid ICU in en/${ns}.${key}`).not.toThrow();
      }
    }
  });

  it("ensures every target locale matches en keys, sorting, ICU syntax, variables, and tags", () => {
    const enNsNames = Object.keys(enNamespaces).sort();

    for (const target of TARGET_LOCALES) {
      expect(Object.keys(target.namespaces).sort()).toEqual(enNsNames);

      for (const [ns, enEntries] of Object.entries(enNamespaces)) {
        const targetEntries = target.namespaces[ns];
        expect(targetEntries, `Missing namespace ${target.locale}/${ns}`).toBeDefined();
        if (!targetEntries) continue;

        const enKeys = Object.keys(enEntries);
        const targetKeys = Object.keys(targetEntries);
        const sortedTargetKeys = [...targetKeys].sort(compareKeys);

        expect(
          targetKeys,
          `Keys in ${target.locale}/${ns}.json must be sorted alphabetically`,
        ).toEqual(sortedTargetKeys);

        const missing = enKeys.filter((k) => !(k in targetEntries));
        const extra = targetKeys.filter((k) => !(k in enEntries));
        expect(missing, `Missing keys in ${target.locale}/${ns}.json`).toEqual([]);
        expect(extra, `Extra keys in ${target.locale}/${ns}.json`).toEqual([]);

        for (const key of enKeys) {
          const enPattern = enEntries[key as keyof typeof enEntries];
          const targetPattern = targetEntries[key];
          expect(typeof targetPattern, `${target.locale}/${ns}.${key} must be a string`).toBe(
            "string",
          );
          if (typeof targetPattern !== "string") continue;
          expect(
            targetPattern.trim().length,
            `Empty translation ${target.locale}/${ns}.${key}`,
          ).toBeGreaterThan(0);

          const enSig = extractIcuSignature(enPattern);
          const targetSig = extractIcuSignature(targetPattern);

          expect(
            [...targetSig.variables].sort(),
            `Variable mismatch in ${target.locale}/${ns}.${key}`,
          ).toEqual([...enSig.variables].sort());
          expect(
            [...targetSig.tags].sort(),
            `Rich-text tag mismatch in ${target.locale}/${ns}.${key}`,
          ).toEqual([...enSig.tags].sort());
        }
      }
    }
  });
});
