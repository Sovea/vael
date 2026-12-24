import { customAlphabet } from "nanoid";

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
const shortNano = customAlphabet(alphabet, 8);
const longNano = customAlphabet(alphabet, 12);

export function createTaskId(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `tsk_${y}${m}${d}_${shortNano()}`;
}

export function shortTaskId(taskId: string): string {
  const parts = taskId.split("_");
  return parts[parts.length - 1] ?? taskId.slice(-8);
}

export function createPrefixedId(
  prefix:
    | "node"
    | "repo"
    | "nrepo"
    | "redge"
    | "mnt"
    | "run"
    | "dsp"
    | "ps"
    | "dec"
    | "art"
    | "pg"
    | "cmd"
    | "auth"
    | "elc"
    | "perm"
    | "term"
    | "ckpt"
    | "rw"
    | "push"
    | "att"
    | "rev"
    | "cns"
    | "cna"
    | "pair"
    | "qmsg",
): string {
  return `${prefix}_${longNano()}`;
}

export function slugify(input: string): string {
  const normalized = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "repo";
}

export const PORT_BASE_OFFSET = 10000;
export const PORT_SLOT_SPAN = 100;
export const DEFAULT_MAX_PORT_SLOTS = 99;

export function portRangeForSlot(slotId: number): {
  slotId: number;
  portBase: number;
  portEnd: number;
} {
  const portBase = PORT_BASE_OFFSET + slotId * PORT_SLOT_SPAN;
  return {
    slotId,
    portBase,
    portEnd: portBase + PORT_SLOT_SPAN - 1,
  };
}
