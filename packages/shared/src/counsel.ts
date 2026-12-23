import type { CounselPosition } from "./domain.js";

/** The parts an adviser is asked to answer in, so answers can be compared point by point. */
export const COUNSEL_SECTIONS = [
  { key: "recommendation", heading: "Recommendation" },
  { key: "reasons", heading: "Deciding reasons" },
  { key: "against", heading: "Strongest case against" },
  { key: "unverified", heading: "Not verified" },
] as const;

export type CounselSectionKey = (typeof COUNSEL_SECTIONS)[number]["key"];
export type CounselSections = Record<CounselSectionKey, string>;

const SECTION_HEADING = new RegExp(
  `^\\s{0,3}(?:#{1,6}\\s+)?(?:\\d+[.)]\\s+)?(\\*\\*|__)?(${COUNSEL_SECTIONS.map((s) => s.heading).join("|")})(:)?(?:\\*\\*|__)?(:)?\\s*(.*)$`,
  "i",
);

/**
 * Splits an adviser's reply into its parts. Returns null when the reply does not follow the
 * requested headings, so callers can show it whole instead.
 */
export function parseCounselAnswer(text: string): CounselSections | null {
  const parts = new Map<CounselSectionKey, string[]>();
  let current: string[] | null = null;
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = null;
    }
    const match = fence || marker ? null : SECTION_HEADING.exec(line);
    const rest = match?.[5]?.trim() ?? "";
    // "Recommendation engines are slow" is prose; a heading ends there, or is bold or has a colon.
    const isHeading = match && (rest === "" || match[1] || match[3] || match[4]);
    const section = isHeading
      ? COUNSEL_SECTIONS.find((s) => s.heading.toLowerCase() === match[2]?.toLowerCase())
      : undefined;
    if (section) {
      current = rest ? [rest] : [];
      parts.set(section.key, current);
    } else {
      current?.push(line);
    }
  }
  const read = (key: CounselSectionKey) => parts.get(key)?.join("\n").trim() ?? "";
  const sections: CounselSections = {
    recommendation: read("recommendation"),
    reasons: read("reasons"),
    against: read("against"),
    unverified: read("unverified"),
  };
  return sections.recommendation && (sections.reasons || sections.against) ? sections : null;
}

const POSITION_LINE =
  /^[ \t>*_`]*POSITION[ \t*_`]*:[ \t*_`]*(kept|revised|changed)\b[ \t*_`.]*$/gim;
const RECOMMENDATION_LINE = /^[ \t>*_`]*RECOMMENDATION[ \t*_`]*:[ \t]*(.+)$/gm;

/**
 * Reads the two closing lines of a Lead reply that weighed counsel, and returns the reply without
 * them.
 */
export function parseCounselWeighing(text: string): {
  position: CounselPosition;
  conclusion: string | null;
  reply: string;
} {
  const position = [...text.matchAll(POSITION_LINE)].at(-1);
  const conclusion = [...text.matchAll(RECOMMENDATION_LINE)].at(-1);
  let reply = text;
  for (const line of [position, conclusion]) {
    if (line) reply = reply.replace(line[0], "");
  }
  return {
    position: (position?.[1]?.toLowerCase() as CounselPosition | undefined) ?? "unknown",
    conclusion: conclusion?.[1]?.replace(/^[*_`\s]+|[*_`\s]+$/g, "") || null,
    reply: reply.trim(),
  };
}
