// Minimal QR code encoder — byte mode, error-correction level M, versions
// 1–6 (up to 106 bytes of payload; a LAN URL is far below that). Implemented
// locally so onboarding never leaks the URL to an external QR service.
//
// Follows ISO/IEC 18004: data + Reed-Solomon EC over GF(256), zigzag
// placement, best-of-8 masking by penalty score.

// Per version 1..6 at level M: [data codewords total, EC codewords per block, blocks].
const VERSIONS = [
  [16, 10, 1],
  [28, 16, 1],
  [44, 26, 1],
  [64, 18, 2],
  [86, 24, 2],
  [108, 16, 4],
];

// Alignment pattern center coordinates per version 1..6.
const ALIGNMENT = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];

// ---- GF(256) arithmetic (polynomial 0x11d) ---------------------------------

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

// Reed-Solomon generator polynomial for `degree` EC codewords.
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly.reverse(); // highest degree first
}

function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const rem = new Uint8Array(degree);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

// ---- codeword assembly ------------------------------------------------------

function buildCodewords(bytes, version) {
  const [dataCw, ecPerBlock, blocks] = VERSIONS[version - 1];

  // Bit stream: mode 0100, 8-bit length, data, terminator, pad bytes.
  const bits = [];
  const push = (val, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, dataCw * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  for (let pad = 0xec; data.length < dataCw; pad ^= 0xec ^ 0x11) data.push(pad);

  // Split into blocks (short blocks first), compute EC, interleave.
  const shortLen = Math.floor(dataCw / blocks);
  const longBlocks = dataCw % blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (let i = 0; i < blocks; i++) {
    const len = shortLen + (i >= blocks - longBlocks ? 1 : 0);
    const block = data.slice(off, off + len);
    off += len;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }
  const out = [];
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of ecBlocks) out.push(b[i]);
  }
  return out;
}

// ---- matrix -----------------------------------------------------------------

function makeMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(0));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => {
    modules[y][x] = dark ? 1 : 0;
    reserved[y][x] = true;
  };

  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);

  for (const cy of ALIGNMENT[version - 1]) {
    for (const cx of ALIGNMENT[version - 1]) {
      if (reserved[cy][cx]) continue; // overlaps a finder
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (!reserved[6][i]) set(i, 6, i % 2 === 0);
    if (!reserved[i][6]) set(6, i, i % 2 === 0);
  }

  // Reserve format info areas (values written later) + dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[i][8] = true;
      reserved[8][i] = true;
    }
    if (i < 8) {
      reserved[8][size - 1 - i] = true;
      reserved[size - 1 - i][8] = true;
    }
  }
  set(8, size - 8, true);

  return { size, modules, reserved };
}

function placeData(m, codewords) {
  const { size, modules, reserved } = m;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  const bitAt = (i) => (i < totalBits ? (codewords[i >> 3] >>> (7 - (i & 7))) & 1 : 0);
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col = 5; // timing column is skipped entirely
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (const x of [col, col - 1]) {
        if (!reserved[y][x]) modules[y][x] = bitAt(bitIdx++);
      }
    }
    upward = !upward;
  }
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(m, mask) {
  const { size, modules, reserved } = m;
  const fn = MASKS[mask];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!reserved[y][x] && fn(x, y)) modules[y][x] ^= 1;
    }
  }
}

function writeFormat(m, mask) {
  const { size, modules } = m;
  const data = (0b00 << 3) | mask; // EC level M = 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => (bits >>> i) & 1;
  const put = (x, y, v) => {
    modules[y][x] = v;
  };
  for (let i = 0; i <= 5; i++) put(8, i, bit(i));
  put(8, 7, bit(6));
  put(8, 8, bit(7));
  put(7, 8, bit(8));
  for (let i = 9; i < 15; i++) put(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) put(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) put(8, size - 15 + i, bit(i));
}

function penalty(m) {
  const { size, modules } = m;
  let score = 0;

  const lineScore = (getter) => {
    for (let i = 0; i < size; i++) {
      let run = 1;
      let bitsStr = '';
      for (let j = 0; j < size; j++) {
        bitsStr += getter(i, j);
        if (j > 0 && getter(i, j) === getter(i, j - 1)) {
          if (++run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
      // Finder-like 1:1:3:1:1 with 4-module light margin on either side.
      for (let idx = bitsStr.indexOf('10111010000'); idx !== -1; idx = bitsStr.indexOf('10111010000', idx + 1)) score += 40;
      for (let idx = bitsStr.indexOf('00001011101'); idx !== -1; idx = bitsStr.indexOf('00001011101', idx + 1)) score += 40;
    }
  };
  lineScore((r, c) => modules[r][c]);
  lineScore((c, r) => modules[r][c]);

  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = modules[y][x];
      if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) score += 3;
    }
  }

  let dark = 0;
  for (const row of m.modules) for (const v of row) dark += v;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

// Encodes text as a QR module matrix. Returns { size, modules } where
// modules[y][x] is 1 for dark, or null when the text does not fit v1–6.
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= VERSIONS.length; v++) {
    if (bytes.length <= VERSIONS[v - 1][0] - 2) {
      version = v;
      break;
    }
  }
  if (!version) return null;

  const codewords = buildCodewords(bytes, version);
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = makeMatrix(version);
    placeData(m, codewords);
    applyMask(m, mask);
    writeFormat(m, mask);
    const s = penalty(m);
    if (s < bestScore) {
      bestScore = s;
      best = m;
    }
  }
  return { size: best.size, modules: best.modules };
}

// Internals exposed for the encoder's unit tests only.
export const _internals = { buildCodewords, makeMatrix, placeData, applyMask, writeFormat, penalty };

// Draws the matrix onto a canvas, quiet zone included, sized for crisp
// rendering at the element's CSS pixel size.
export function drawQR(canvas, text) {
  const qr = qrMatrix(text);
  if (!qr) return false;
  const quiet = 4;
  const total = qr.size + quiet * 2;
  const scale = 4;
  canvas.width = total * scale;
  canvas.height = total * scale;
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000000';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[y][x]) g.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
    }
  }
  return true;
}
