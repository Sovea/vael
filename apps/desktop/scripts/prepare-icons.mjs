import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

// Precomputed IEEE 802.3 CRC-32 lookup table for PNG chunks.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes a non-interlaced 8-bit PNG buffer (Grayscale, RGB, Indexed, Grayscale+Alpha, RGBA)
 * into a flat RGBA Uint8Array using only Node built-in `zlib`.
 */
export function decodePngToRgba(pngBuffer) {
  if (pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Input is not a valid PNG file");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) break;
    const chunk = pngBuffer.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) {
    throw new Error("PNG is missing a valid IHDR chunk");
  }
  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8-bit PNG)`);
  }
  if (interlace !== 0) {
    throw new Error("Interlaced PNG icons are not supported");
  }

  const bytesPerPixel =
    colorType === 6
      ? 4
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 0 || colorType === 3
            ? 1
            : 0;
  if (bytesPerPixel === 0) {
    throw new Error(`Unsupported PNG color type: ${colorType}`);
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const rowStride = width * bytesPerPixel;
  const expectedLen = height * (rowStride + 1);
  if (inflated.length < expectedLen) {
    throw new Error(
      `Corrupt PNG image data (expected ${expectedLen} bytes, got ${inflated.length})`,
    );
  }

  const raw = new Uint8Array(height * rowStride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (rowStride + 1)];
    const srcRow = y * (rowStride + 1) + 1;
    const dstRow = y * rowStride;
    const prevRow = (y - 1) * rowStride;

    for (let x = 0; x < rowStride; x++) {
      const filt = inflated[srcRow + x];
      const a = x >= bytesPerPixel ? raw[dstRow + x - bytesPerPixel] : 0;
      const b = y > 0 ? raw[prevRow + x] : 0;
      const c = x >= bytesPerPixel && y > 0 ? raw[prevRow + x - bytesPerPixel] : 0;
      let val = filt;
      if (filter === 1) val = (filt + a) & 0xff;
      else if (filter === 2) val = (filt + b) & 0xff;
      else if (filter === 3) val = (filt + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) {
        throw new Error(`Unsupported PNG filter type: ${filter}`);
      }
      raw[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  const pixelCount = width * height;
  if (colorType === 6) {
    rgba.set(raw);
  } else if (colorType === 2) {
    for (let i = 0; i < pixelCount; i++) {
      const si = i * 3;
      const di = i * 4;
      rgba[di] = raw[si];
      rgba[di + 1] = raw[si + 1];
      rgba[di + 2] = raw[si + 2];
      rgba[di + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < pixelCount; i++) {
      const si = i * 2;
      const di = i * 4;
      const g = raw[si];
      rgba[di] = g;
      rgba[di + 1] = g;
      rgba[di + 2] = g;
      rgba[di + 3] = raw[si + 1];
    }
  } else if (colorType === 0) {
    for (let i = 0; i < pixelCount; i++) {
      const di = i * 4;
      const g = raw[i];
      rgba[di] = g;
      rgba[di + 1] = g;
      rgba[di + 2] = g;
      rgba[di + 3] = 255;
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error("Indexed PNG is missing PLTE chunk");
    for (let i = 0; i < pixelCount; i++) {
      const idx = raw[i];
      const pi = idx * 3;
      const di = i * 4;
      rgba[di] = palette[pi] ?? 0;
      rgba[di + 1] = palette[pi + 1] ?? 0;
      rgba[di + 2] = palette[pi + 2] ?? 0;
      rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

/**
 * Exact premultiplied-alpha area-averaging resampler (crisp downscaling with zero dark haloing).
 */
export function resizeRgbaArea(srcRgba, srcW, srcH, dstSize) {
  if (srcW === dstSize && srcH === dstSize) {
    return new Uint8Array(srcRgba);
  }
  const dst = new Uint8Array(dstSize * dstSize * 4);
  const scaleX = srcW / dstSize;
  const scaleY = srcH / dstSize;

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const yStart = Math.floor(sy0);
    const yEnd = Math.min(srcH, Math.ceil(sy1));

    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const xStart = Math.floor(sx0);
      const xEnd = Math.min(srcW, Math.ceil(sx1));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let totalWeight = 0;

      for (let sy = yStart; sy < yEnd; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = xStart; sx < xEnd; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const si = (sy * srcW + sx) * 4;
          const a = srcRgba[si + 3] / 255;
          sumR += srcRgba[si] * a * w;
          sumG += srcRgba[si + 1] * a * w;
          sumB += srcRgba[si + 2] * a * w;
          sumA += a * w;
          totalWeight += w;
        }
      }

      const di = (dy * dstSize + dx) * 4;
      if (totalWeight > 0 && sumA > 0) {
        const outA = sumA / totalWeight;
        dst[di] = Math.min(255, Math.round(sumR / sumA));
        dst[di + 1] = Math.min(255, Math.round(sumG / sumA));
        dst[di + 2] = Math.min(255, Math.round(sumB / sumA));
        dst[di + 3] = Math.min(255, Math.round(outA * 255));
      }
    }
  }
  return dst;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(rgba, size) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const rowBytes = size * 4;
  const filtered = Buffer.allocUnsafe(size * (rowBytes + 1));
  for (let y = 0; y < size; y++) {
    const srcOff = y * rowBytes;
    const dstOff = y * (rowBytes + 1);
    filtered[dstOff] = 1; // Sub filter
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      filtered[dstOff + 1 + x] = (rgba[srcOff + x] - left) & 0xff;
    }
  }

  const compressed = deflateSync(filtered, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Encodes an uncompressed 32-bit BGRA DIB (BITMAPINFOHEADER + bottom-up XOR + 1-bit AND mask).
 * Required by NSIS `MUI_ICON` and legacy Windows shell slots for icon layers <= 128px.
 */
function encodeRgbaToBmpDib(rgba, size) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  buf.writeUInt32LE(headerSize, 0); // biSize
  buf.writeInt32LE(size, 4); // biWidth
  buf.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  buf.writeUInt16LE(1, 12); // biPlanes
  buf.writeUInt16LE(32, 14); // biBitCount
  buf.writeUInt32LE(0, 16); // biCompression = BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  const xorOffset = headerSize;
  const andOffset = headerSize + xorSize;

  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y; // Bottom-up scanline order
    for (let x = 0; x < size; x++) {
      const si = (srcY * size + x) * 4;
      const di = xorOffset + (y * size + x) * 4;
      const a = rgba[si + 3];
      buf[di] = rgba[si + 2]; // B
      buf[di + 1] = rgba[si + 1]; // G
      buf[di + 2] = rgba[si]; // R
      buf[di + 3] = a; // A
      if (a === 0) {
        const byteIdx = andOffset + y * andRowStride + (x >>> 3);
        buf[byteIdx] |= 0x80 >>> (x & 7);
      }
    }
  }
  return buf;
}

/**
 * Builds a Windows Vista / Windows 11 & NSIS-compliant multi-resolution ICO container:
 * - 16, 24, 32, 48, 64, 128 px as standard uncompressed 32-bit BGRA BMP/DIB
 * - 256 px as lossless RGBA PNG
 */
export function buildWindowsIcoFromPng(pngBuffer) {
  const { width, height, rgba } = decodePngToRgba(pngBuffer);
  const frames = ICO_SIZES.map((size) => {
    const resized = resizeRgbaArea(rgba, width, height, size);
    const data = size >= 256 ? encodeRgbaToPng(resized, size) : encodeRgbaToBmpDib(resized, size);
    return { size, data };
  });

  const header = Buffer.allocUnsafe(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type = ICO
  header.writeUInt16LE(frames.length, 4);

  let dataOffset = 6 + frames.length * 16;
  const dirEntries = frames.map(({ size, data }) => {
    const entry = Buffer.allocUnsafe(16);
    const dim = size >= 256 ? 0 : size;
    entry.writeUInt8(dim, 0);
    entry.writeUInt8(dim, 1);
    entry.writeUInt8(0, 2); // Color palette count (0 for >= 8bpp)
    entry.writeUInt8(0, 3); // Reserved
    entry.writeUInt16LE(1, 4); // Color planes
    entry.writeUInt16LE(32, 6); // Bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(dataOffset, 12);
    dataOffset += data.length;
    return entry;
  });

  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.data)]);
}

/**
 * Generates `outIcoPath` from `sourcePngPath` when missing or stale (based on mtime).
 */
export function ensureWindowsIco(sourcePngPath, outIcoPath) {
  if (!existsSync(sourcePngPath)) return null;
  let needsWrite = !existsSync(outIcoPath);
  if (!needsWrite) {
    try {
      needsWrite = statSync(sourcePngPath).mtimeMs > statSync(outIcoPath).mtimeMs;
    } catch {
      needsWrite = true;
    }
  }
  if (needsWrite) {
    mkdirSync(path.dirname(outIcoPath), { recursive: true });
    const ico = buildWindowsIcoFromPng(readFileSync(sourcePngPath));
    writeFileSync(outIcoPath, ico);
  }
  return outIcoPath;
}

/**
 * Copies runtime icon PNGs (`icon-192.png`, `icon-512.png`) into `rendererOutDir` so
 * `DesktopTrayManager` and `BrowserWindow` can load them inside packaged `app.asar` builds.
 */
export function copyRuntimeIconsToRenderer(iconsDir, rendererOutDir) {
  if (!iconsDir || !existsSync(iconsDir)) return;
  mkdirSync(rendererOutDir, { recursive: true });
  for (const name of ["icon-192.png", "icon-512.png"]) {
    const src = path.join(iconsDir, name);
    if (existsSync(src)) {
      copyFileSync(src, path.join(rendererOutDir, name));
    }
  }
}
