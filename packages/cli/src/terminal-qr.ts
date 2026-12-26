import { encode } from "uqr";

export interface RenderTerminalQrOptions {
  /** Use ANSI black-on-bright-white escape codes for reliable scanning on dark & light terminals. */
  ansi?: boolean;
  /** Quiet-zone width in QR modules (default: 2). */
  border?: number;
}

/**
 * Renders a compact, scannable UTF-8 half-block QR code (`▀`, `▄`, `█`, ` `) where each terminal
 * row packs two vertical QR modules. Forces black modules on a bright-white quiet zone when ANSI
 * escapes are enabled so both dark and light terminal themes scan reliably on mobile cameras.
 */
export function renderTerminalQr(text: string, options?: RenderTerminalQrOptions): string {
  const ansi = options?.ansi ?? true;
  const border = options?.border ?? 2;
  const result = encode(text, { ecc: "L", border });
  const matrix = result.data;
  const size = matrix.length;
  const lines: string[] = [];

  const prefix = ansi ? "\x1b[30;107m" : "";
  const suffix = ansi ? "\x1b[0m" : "";

  for (let row = 0; row < size; row += 2) {
    const topRow = matrix[row] ?? [];
    const bottomRow = matrix[row + 1] ?? [];
    let line = "";
    for (let col = 0; col < size; col += 1) {
      const topDark = Boolean(topRow[col]);
      const bottomDark = Boolean(bottomRow[col]);
      if (topDark && bottomDark) {
        line += "█";
      } else if (topDark) {
        line += "▀";
      } else if (bottomDark) {
        line += "▄";
      } else {
        line += " ";
      }
    }
    lines.push(`${prefix}${line}${suffix}`);
  }

  return lines.join("\n");
}
