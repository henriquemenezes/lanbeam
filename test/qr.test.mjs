// Round-trip test for the local QR encoder: rasterize the module matrix and
// decode it with jsqr (an independent decoder). Run: node test/qr.test.mjs
// (requires `npm install` in test/ for jsqr, or JSQR_PATH).

import { createRequire } from 'node:module';
import assert from 'node:assert';
import { qrMatrix } from '../web/js/qr.js';

const require = createRequire(import.meta.url);
let jsQR;
try {
  jsQR = require('jsqr');
} catch {
  const p = process.env.JSQR_PATH;
  if (!p) {
    console.error('jsqr not found: run `npm install` in test/ or set JSQR_PATH');
    process.exit(2);
  }
  jsQR = require(p);
}

function rasterize(qr, scale = 8, quiet = 4) {
  const total = (qr.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(total * total * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = (x + quiet) * scale + dx;
          const py = (y + quiet) * scale + dy;
          const i = (py * total + px) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return { data, width: total, height: total };
}

const samples = [
  'https://192.168.1.10:8443',            // typical LAN URL (v2)
  'https://10.0.0.5:8443',                // short (v1..2)
  'https://[fd00::1]:8443/some/path',     // longer, mixed chars
  'A',                                    // minimal (v1)
  'x'.repeat(106),                        // max capacity of v6-M
];

for (const text of samples) {
  const qr = qrMatrix(text);
  assert.ok(qr, `qrMatrix returned null for ${JSON.stringify(text)}`);
  const img = rasterize(qr);
  const decoded = jsQR(img.data, img.width, img.height);
  assert.ok(decoded, `jsqr could not decode QR for ${JSON.stringify(text)}`);
  assert.strictEqual(decoded.data, text, `round-trip mismatch for ${JSON.stringify(text)}`);
  console.log(`✓ v${(qr.size - 17) / 4} QR round-trips: ${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`);
}

assert.strictEqual(qrMatrix('x'.repeat(107)), null, 'over-capacity input must return null');
console.log('✓ over-capacity input rejected cleanly');

console.log('\nQR ENCODER TESTS PASSED');
