import { describe, expect, it } from "vitest";
import { parseCounselAnswer, parseCounselWeighing } from "./counsel.js";

describe("parseCounselAnswer", () => {
  it("splits a reply into its parts and drops text before the first heading", () => {
    const sections = parseCounselAnswer(
      [
        "I checked the schema.",
        "",
        "### Recommendation",
        "Use a table.",
        "",
        "### Deciding reasons",
        "- The log is append-only.",
        "```md",
        "### Not verified",
        "```",
        "### Strongest case against",
        "One more migration.",
        "### Not verified",
        "Write volume.",
      ].join("\n"),
    );
    expect(sections).toEqual({
      recommendation: "Use a table.",
      reasons: "- The log is append-only.\n```md\n### Not verified\n```",
      against: "One more migration.",
      unverified: "Write volume.",
    });
  });

  it("accepts bold and colon headings with the text on the same line", () => {
    expect(
      parseCounselAnswer(
        "**Recommendation:** Use a table.\n**Deciding reasons**\nIt is one value.\nNot verified: volume",
      ),
    ).toEqual({
      recommendation: "Use a table.",
      reasons: "It is one value.",
      against: "",
      unverified: "volume",
    });
  });

  it("returns null when the headings are missing, so the reply can be shown whole", () => {
    expect(parseCounselAnswer("Use a table, because the log is append-only.")).toBeNull();
    expect(
      parseCounselAnswer("Recommendation engines are slow.\nDeciding reasons vary."),
    ).toBeNull();
    expect(parseCounselAnswer("### Recommendation\nUse a table.")).toBeNull();
  });
});

describe("parseCounselWeighing", () => {
  it("reads the closing lines and removes them from the reply", () => {
    expect(
      parseCounselWeighing(
        "Both reject the log.\n\nRECOMMENDATION: **Use a table.**\nPOSITION: changed",
      ),
    ).toEqual({
      position: "changed",
      conclusion: "Use a table.",
      reply: "Both reject the log.",
    });
  });

  it("reports an unknown position when the Lead did not state one", () => {
    expect(parseCounselWeighing("I still prefer the log.")).toEqual({
      position: "unknown",
      conclusion: null,
      reply: "I still prefer the log.",
    });
  });
});
