import { encode } from "uqr";

// Keep the registration URL entirely local. The SVG path contains only module
// coordinates and leaves the four-module quiet zone intact.
export function qrGeometry(url: string) {
  if (!url || url.length > 4096) return null;
  try {
    const { size, data } = encode(url, { border: 4, ecc: "M" });
    const path = data
      .map((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")).join(""))
      .join("");
    return { size, path };
  } catch {
    return null;
  }
}
