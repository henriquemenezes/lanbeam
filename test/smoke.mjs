// Browser smoke test: two tabs discover each other via the local relay,
// establish the encrypted WebRTC session, and exchange text + a file.
// Run: node test/smoke.mjs (server must be listening on localhost:8099).

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert';

const require = createRequire(import.meta.url);
const { chromium } = require('/home/hamsa/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');

const EXECUTABLE = `${process.env.HOME}/.cache/ms-playwright/chromium-1217/chrome-linux64/chrome`;
const URL = 'http://localhost:8099';

const browser = await chromium.launch({
  executablePath: EXECUTABLE,
  headless: true,
  args: ['--no-sandbox'],
});

try {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const a = await ctx.newPage();
  const b = await ctx.newPage();
  const errors = [];
  for (const [name, page] of [['A', a], ['B', b]]) {
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  }

  await a.goto(URL);
  await b.goto(URL);

  // Both get identities and see each other.
  await a.waitForSelector('#self-chip:not([hidden])');
  await b.waitForSelector('#self-chip:not([hidden])');
  await a.waitForSelector('.peer');
  await b.waitForSelector('.peer');
  const nameB = await b.locator('#self-name').textContent();
  const peerSeenByA = await a.locator('.peer-name').first().textContent();
  assert.strictEqual(peerSeenByA, nameB, 'A should see B by name');
  console.log('✓ discovery: A sees', peerSeenByA);

  // A dials B; both sides must reach the open state with matching SAS.
  await a.locator('.peer').first().click();
  await a.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  await b.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  const sasA = await a.locator('#sas-code').textContent();
  const sasB = await b.locator('#sas-code').textContent();
  assert.strictEqual(sasA, sasB, 'verification codes must match');
  console.log('✓ session open, SAS match:', sasA);

  // Text A -> B.
  const secret = 'hunter2-⚡-token';
  await a.fill('#text-input', secret);
  await a.click('#send-btn');
  await b.waitForSelector('.feed-item.in .bubble-text');
  assert.strictEqual(await b.locator('.feed-item.in .bubble-text').textContent(), secret);
  console.log('✓ text A→B delivered');

  // Text B -> A.
  await b.fill('#text-input', 'pong');
  await b.click('#send-btn');
  await a.waitForSelector('.feed-item.in .bubble-text');
  assert.strictEqual(await a.locator('.feed-item.in .bubble-text').textContent(), 'pong');
  console.log('✓ text B→A delivered');

  // File B -> A (65 KB spanning several 16 KiB chunks), A must accept.
  const payload = Buffer.alloc(65 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const downloadPromise = a.waitForEvent('download', { timeout: 20000 });
  await b.setInputFiles('#file-input', {
    name: 'sample.bin', mimeType: 'application/octet-stream', buffer: payload,
  });
  await a.waitForSelector('#offer-dialog[open]');
  await a.click('#offer-accept');
  const download = await downloadPromise;
  const got = readFileSync(await download.path());
  assert.strictEqual(download.suggestedFilename(), 'sample.bin');
  assert.ok(got.equals(payload), 'file content must survive encryption round-trip');
  console.log('✓ file B→A transferred intact (65 KB)');

  // Session teardown returns both to the radar.
  await a.click('#session-back');
  await b.waitForSelector('#peers-view:not([hidden])', { timeout: 10000 });
  console.log('✓ session close propagates');

  if (errors.length) {
    console.error('page errors:', errors);
    process.exit(1);
  }
  console.log('\nALL SMOKE TESTS PASSED');
} finally {
  await browser.close();
}
