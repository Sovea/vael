import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextToClipboard } from "./clipboard.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("copyTextToClipboard", () => {
  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    expect(await copyTextToClipboard("hello vael")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello vael");
  });

  it("falls back to hidden textarea + execCommand when navigator.clipboard is unavailable (HTTP LAN)", async () => {
    vi.stubGlobal("navigator", {});

    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      parentNode: null as { removeChild: (node: unknown) => void } | null,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const fakeBody = {
      appendChild: vi.fn((node: typeof fakeTextarea) => {
        appended.push(node);
        node.parentNode = fakeBody;
      }),
      removeChild: vi.fn((node: unknown) => {
        removed.push(node);
      }),
    };
    const execCommand = vi.fn(() => true);
    const activeEl = { focus: vi.fn() };
    vi.stubGlobal("document", {
      body: fakeBody,
      activeElement: activeEl,
      createElement: vi.fn(() => fakeTextarea),
      execCommand,
    });

    expect(await copyTextToClipboard("lan text")).toBe(true);
    expect(fakeTextarea.value).toBe("lan text");
    expect(fakeTextarea.select).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(activeEl.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(appended).toHaveLength(1);
    expect(removed).toHaveLength(1);
  });

  it("falls back to execCommand when navigator.clipboard.writeText rejects and returns false for empty input", async () => {
    expect(await copyTextToClipboard("")).toBe(false);

    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error("NotAllowedError");
        }),
      },
    });
    vi.stubGlobal("document", undefined);

    expect(await copyTextToClipboard("blocked")).toBe(false);
  });
});
