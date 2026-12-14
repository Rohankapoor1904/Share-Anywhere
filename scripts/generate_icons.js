const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/**
 * Generates an anti-aliased RGBA pixel buffer for the Share Anywhere / LocalShare icon
 * matching Android's ic_launcher (#0f172a canvas + #38bdf8 up arrow + #3b82f6 down arrow).
 * @param {number} size
 * @returns {Buffer} RGBA buffer (size * size * 4)
 */
function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4; // 4x4 supersampling per pixel for crisp edges
  const invTotalSamples = 1 / (ss * ss);

  // Normalized 0..1 geometry centered at (0.5, 0.5), derived from ic_launcher_foreground.xml (108x108)
  const scale = 1.24;
  const mapPt = ([px, py]) => [
    ((px - 54) * scale) / 108 + 0.5,
    ((py - 54) * scale) / 108 + 0.5
  ];

  const upArrow = [
    [31, 45],
    [45, 31],
    [59, 45],
    [52, 45],
    [52, 66],
    [40, 66],
    [40, 45]
  ].map(mapPt);

  const downArrow = [
    [77, 63],
    [63, 77],
    [49, 63],
    [56, 63],
    [56, 42],
    [68, 42],
    [68, 63]
  ].map(mapPt);

  function pointInPoly(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0];
      const yi = poly[i][1];
      const xj = poly[j][0];
      const yj = poly[j][1];
      const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  // Signed distance to centered rounded rectangle in [0, 1] space
  const pad = size <= 24 ? 0.03 : 0.055;
  const halfExtent = 0.5 - pad;
  const radius = halfExtent * 0.44;
  function roundedRectSdf(nx, ny) {
    const dx = Math.abs(nx - 0.5) - (halfExtent - radius);
    const dy = Math.abs(ny - 0.5) - (halfExtent - radius);
    const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
    const inside = Math.min(Math.max(dx, dy), 0);
    return outside + inside - radius;
  }

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          const nx = (x + (sx + 0.5) / ss) / size;
          const ny = (y + (sy + 0.5) / ss) / size;
          const sdf = roundedRectSdf(nx, ny);
          if (sdf > 0) continue;

          // Subtle background gradient + crisp rim stroke inside rounded square
          const grad = Math.max(0, Math.min(1, ny));
          let r = Math.round(22 - grad * 9); // #162238 -> #0d1526
          let g = Math.round(34 - grad * 13);
          let b = Math.round(58 - grad * 18);

          const rimWidth = size <= 24 ? 0.05 : 0.028;
          if (sdf > -rimWidth) {
            r = 56;
            g = 78;
            b = 112;
          }

          if (pointInPoly(nx, ny, downArrow)) {
            // Royal blue #3b82f6 with slight vertical depth
            r = Math.round(59 - grad * 8);
            g = Math.round(140 - grad * 18);
            b = 246;
          }
          if (pointInPoly(nx, ny, upArrow)) {
            // Cyan #38bdf8
            r = 56;
            g = Math.round(196 - grad * 16);
            b = 248;
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        const samplesHit = aAcc / 255;
        buf[idx] = Math.round(rAcc / samplesHit);
        buf[idx + 1] = Math.round(gAcc / samplesHit);
        buf[idx + 2] = Math.round(bAcc / samplesHit);
        buf[idx + 3] = Math.round(aAcc * invTotalSamples);
      }
    }
  }

  return buf;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y += 1) {
    const rowOut = y * (1 + size * 4);
    raw[rowOut] = 0;
    rgba.copy(raw, rowOut + 1, y * size * 4, (y + 1) * size * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function encodeIcoDibEntry(size, rgba) {
  // BITMAPINFOHEADER (40 bytes) + bottom-up BGRA pixels + 1-bpp AND mask padded to 4-byte rows
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andSize = andRowBytes * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8); // color + mask height
  buf.writeUInt16LE(1, 12); // planes
  buf.writeUInt16LE(32, 14); // 32-bpp BGRA
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20);

  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y; // bottom-up DIB
    for (let x = 0; x < size; x += 1) {
      const s = (srcY * size + x) * 4;
      const d = headerSize + (y * size + x) * 4;
      buf[d] = rgba[s + 2];     // B
      buf[d + 1] = rgba[s + 1]; // G
      buf[d + 2] = rgba[s];     // R
      buf[d + 3] = rgba[s + 3]; // A

      if (rgba[s + 3] < 128) {
        const maskByte = headerSize + xorSize + y * andRowBytes + (x >> 3);
        buf[maskByte] |= 1 << (7 - (x & 7));
      }
    }
  }

  return buf;
}

function encodeIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type = 1 (ICO)
  header.writeUInt16LE(frames.length, 4);

  const dirEntries = [];
  let offset = 6 + frames.length * 16;

  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(frame.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += frame.data.length;
  }

  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.data)]);
}

function generateIcons() {
  const rootDir = path.resolve(__dirname, '..');
  const assetsDir = path.join(rootDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const png256 = encodePng(256, renderIconRgba(256));
  const pngPath = path.join(assetsDir, 'icon.png');
  fs.writeFileSync(pngPath, png256);

  const dibSizes = [16, 24, 32, 48, 64];
  const icoFrames = dibSizes.map((s) => ({
    size: s,
    data: encodeIcoDibEntry(s, renderIconRgba(s))
  }));
  icoFrames.push({ size: 256, data: png256 });

  const icoPath = path.join(assetsDir, 'icon.ico');
  fs.writeFileSync(icoPath, encodeIco(icoFrames));

  return { pngPath, icoPath };
}

if (require.main === module) {
  const { pngPath, icoPath } = generateIcons();
  // eslint-disable-next-line no-console
  console.info(`Generated PC icons:\n - ${pngPath}\n - ${icoPath}`);
}

module.exports = { generateIcons, renderIconRgba };
