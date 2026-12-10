// Browser smoke test: two tabs discover each other via the local relay,
// establish the encrypted WebRTC session, confirm the SAS, and exchange
// text + a file (integrity-checked after the crypto round-trip).
//
// Hermetic: builds and starts the server itself on an ephemeral port.
// Run: node test/smoke.mjs
//
// Dependency resolution (first match wins):
//   playwright-core:  normal `require('playwright-core')` (e.g. after
//                     `npm install` in test/), else $PLAYWRIGHT_CORE_PATH.
//   chromium binary:  $CHROME_PATH, else newest ~/.cache/ms-playwright
//                     chromium, else chromium/google-chrome on $PATH,
//                     else playwright-core's own registry.

import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const require = createRequire(import.meta.url);
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function resolvePlaywright() {
  try {
    return require('playwright-core');
  } catch {
    const p = process.env.PLAYWRIGHT_CORE_PATH;
    if (p) return require(p);
    console.error('playwright-core not found: run `npm install` in test/ or set PLAYWRIGHT_CORE_PATH');
    process.exit(2);
  }
}

function resolveChromium() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    const dirs = readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = join(cache, d, sub);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome']) {
    try {
      return execFileSync('command', ['-v', bin], { encoding: 'utf8', shell: '/bin/sh' }).trim();
    } catch { /* keep looking */ }
  }
  return undefined; // let playwright-core try its own registry
}

const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer();
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
  srv.on('error', reject);
});

// ---- build & start the server on an ephemeral port -------------------------

const workDir = mkdtempSync(join(tmpdir(), 'lanbeam-smoke-'));
const binPath = join(workDir, 'lanbeam');
execFileSync('go', ['build', '-o', binPath, '.'], { cwd: projectRoot, stdio: 'inherit' });

const port = await freePort();
const URL = `http://127.0.0.1:${port}`;
const server = spawn(binPath, ['-http', `127.0.0.1:${port}`, '-addr', '127.0.0.1:0'], { stdio: 'ignore' });

const deadline = Date.now() + 10000;
for (;;) {
  try {
    const res = await fetch(`${URL}/healthz`);
    if (res.ok) break;
  } catch { /* not up yet */ }
  if (Date.now() > deadline) {
    console.error('server did not become ready');
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 100));
}

const { chromium } = resolvePlaywright();
const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
  args: ['--no-sandbox'],
});

try {
  // Two separate browser contexts simulate two independent devices: separate
  // IndexedDB identity keys, separate localStorage (TOFU + preferred name).
  const ctxA = await browser.newContext({ acceptDownloads: true });
  const ctxB = await browser.newContext({ acceptDownloads: true });
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const errors = [];
  for (const [name, page] of [['A', a], ['B', b]]) {
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => {
      // A rejected name is an expected outcome the app renders itself, but
      // the browser still logs the non-2xx fetch to the console.
      if (m.location()?.url?.endsWith('/name')) return;
      if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`);
    });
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

  // Renaming: the server owns uniqueness, so a second claim of the same name
  // is refused with a message instead of producing two identical cards.
  await a.click('#self-chip');
  await a.fill('#name-input', '  Estação  de Trabalho ');
  await a.click('#name-save');
  await a.waitForSelector('#name-dialog', { state: 'hidden' });
  assert.strictEqual(await a.locator('#self-name').textContent(), 'Estação de Trabalho',
    'the server-normalized name must be shown back');
  await b.waitForFunction(() => document.querySelector('.peer-name')?.textContent === 'Estação de Trabalho');
  console.log('✓ rename propagates to the other device');

  await b.click('#self-chip');
  await b.fill('#name-input', 'estação de trabalho'); // same name, different case
  await b.click('#name-save');
  await b.waitForSelector('#name-error:not([hidden])');
  assert.ok(await b.locator('#name-dialog').evaluate((d) => d.open),
    'a rejected name must keep the dialog open');
  assert.notStrictEqual(await b.locator('#self-name').textContent(), 'Estação de Trabalho');
  await b.click('#name-cancel');
  console.log('✓ duplicate name rejected by the server');

  // Incoming connections need consent: B declines, and no panel opens.
  await a.locator('.peer').first().click();
  await b.waitForSelector('#connect-dialog[open]');
  assert.strictEqual(await b.locator('#connect-name').textContent(), 'Estação de Trabalho');
  await b.click('#connect-decline');
  await b.waitForSelector('#connect-dialog', { state: 'hidden' });
  await a.waitForSelector('#peers-view:not([hidden])', { timeout: 10000 });
  assert.ok(await b.locator('#session-view').isHidden(), 'declining must not open a session panel');
  console.log('✓ connection request declined on both sides');

  // SAS mismatch ("Codes differ") closes the session on both sides without
  // pinning the device as trusted.
  await a.locator('.peer').first().click();
  await b.waitForSelector('#connect-dialog[open]');
  await b.click('#connect-accept');
  await a.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  await b.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  await b.click('#sas-mismatch');
  await a.waitForSelector('#peers-view:not([hidden])', { timeout: 10000 });
  await b.waitForSelector('#peers-view:not([hidden])', { timeout: 10000 });
  console.log('✓ SAS mismatch closes session on both sides');

  // A dials B again; B accepts and both sides reach the open state with
  // matching SAS.
  await a.locator('.peer').first().click();
  await b.waitForSelector('#connect-dialog[open]');
  assert.ok(await a.locator('#session-view').isVisible(), 'caller waits in the session view');
  await b.click('#connect-accept');
  await a.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  await b.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  const sasA = await a.locator('#sas-code').textContent();
  const sasB = await b.locator('#sas-code').textContent();
  assert.strictEqual(sasA, sasB, 'verification codes must match');
  console.log('✓ session open, SAS match:', sasA);

  // The composer stays locked until the SAS is confirmed on each device, and
  // incoming content is held back until the receiver confirms too.
  assert.ok(await a.locator('#text-input').isDisabled(), 'composer must be locked before SAS confirmation');
  assert.ok(await a.locator('#send-btn').isDisabled(), 'send must be locked before SAS confirmation');
  await a.click('#sas-confirm');
  await a.waitForSelector('#text-input:not([disabled])');

  const secret = 'hunter2-⚡-token';
  await a.fill('#text-input', secret);
  await a.click('#send-btn');
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(await b.locator('.feed-item.in').count(), 0,
    'incoming messages must not render before the receiver confirms the SAS');

  await b.click('#sas-confirm');
  await b.waitForSelector('#text-input:not([disabled])');
  await b.waitForSelector('.feed-item.in .bubble-text');
  assert.strictEqual(await b.locator('.feed-item.in .bubble-text').textContent(), secret);
  console.log('✓ SAS gate blocks sending & incoming content until confirmed, then delivers A→B');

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

  // Sender-side cancel: B offers another file and cancels while A's accept
  // dialog is still open; B's bubble settles as "Cancelled" and A's dialog
  // closes automatically (no stale dialog left behind).
  await b.setInputFiles('#file-input', {
    name: 'cancelled.bin', mimeType: 'application/octet-stream', buffer: payload,
  });
  await a.waitForSelector('#offer-dialog[open]');
  await b.click('.feed-item.out .file-cancel');
  await b.waitForFunction(() => [...document.querySelectorAll('.feed-item.out .file-status')]
    .some((el) => el.textContent === 'Cancelled'));
  await a.waitForSelector('#offer-dialog', { state: 'hidden', timeout: 5000 });
  console.log('✓ transfer cancel settles sender and closes receiver offer dialog');

  // Session teardown returns both to the radar.
  await a.click('#session-back');
  await b.waitForSelector('#peers-view:not([hidden])', { timeout: 10000 });
  console.log('✓ session close propagates');

  // Resume: B's SSE stream dies (page reload) and reconnects with the
  // persisted resume key inside the grace window, so B keeps the same
  // identity and A sees no roster churn (no peer-left/peer-joined flicker).
  const nameBefore = await b.locator('#self-name').textContent();
  await b.reload();
  await b.waitForSelector('#self-chip:not([hidden])');
  assert.strictEqual(await b.locator('#self-name').textContent(), nameBefore,
    'B must resume the same identity after its stream drops');
  assert.strictEqual(await a.locator('.peer').count(), 1, 'A roster must stay stable');
  assert.strictEqual(await a.locator('.peer-name').first().textContent(), nameBefore);
  console.log('✓ SSE reconnect resumes the same identity');

  // TOFU: both sides confirmed the SAS earlier, so a second session with the
  // same device must auto-verify — composer unlocks without the gate.
  await a.locator('.peer').first().click();
  await b.waitForSelector('#connect-dialog[open]');
  assert.match(await b.locator('#connect-trust').textContent(), /verified this device/,
    'the request must say the device was verified before');
  await b.click('#connect-accept');
  await a.waitForSelector('#sas:not([hidden])', { timeout: 15000 });
  await a.waitForSelector('#text-input:not([disabled])', { timeout: 5000 });
  assert.ok(await a.locator('#sas-verify').isHidden(), 'trusted session must skip the SAS gate');
  await b.waitForSelector('#text-input:not([disabled])', { timeout: 5000 });
  console.log('✓ TOFU: previously verified device auto-trusts');

  if (errors.length) {
    console.error('page errors:', errors);
    process.exit(1);
  }
  console.log('\nALL SMOKE TESTS PASSED');
} finally {
  await browser.close();
  server.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
