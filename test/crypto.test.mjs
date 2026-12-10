// Unit tests for web/js/crypto.js (runs directly on Node 22+ WebCrypto, zero
// npm dependencies). Verifies directional encryption, monotonic counter nonces,
// anti-reflection/replay, and that TOFU identity-substitution attacks fail.

import assert from 'node:assert';
import {
  generateKeyPair,
  exportPublicKey,
  deriveSession,
  encryptFrame,
  decryptFrame,
  signSessionKey,
  verifySessionKey,
  fingerprintOf,
} from '../web/js/crypto.js';

async function makeIdentity() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const pubB64 = Buffer.from(raw).toString('base64');
  return { keyPair, pubB64 };
}

// 1. Honest handshake with identities: matching SAS, directional round-trip.
{
  const [kpA, kpB, idA, idB] = await Promise.all([
    generateKeyPair(), generateKeyPair(), makeIdentity(), makeIdentity(),
  ]);
  const [pubA, pubB] = await Promise.all([exportPublicKey(kpA), exportPublicKey(kpB)]);

  const sigA = await signSessionKey(idA, pubA);
  const sigB = await signSessionKey(idB, pubB);
  assert.strictEqual(await verifySessionKey(idA.pubB64, sigA, pubA), true);
  assert.strictEqual(await verifySessionKey(idB.pubB64, sigB, pubB), true);
  assert.strictEqual(await verifySessionKey(idA.pubB64, sigA, pubB), false, 'signature must bind ephemeral key');

  const fpA = await fingerprintOf(idA.pubB64);
  assert.match(fpA, /^[0-9a-f]{64}$/);

  const sessA = await deriveSession(kpA, pubA, pubB, {
    initiator: true, myIdPub: idA.pubB64, theirIdPub: idB.pubB64,
  });
  const sessB = await deriveSession(kpB, pubB, pubA, {
    initiator: false, myIdPub: idB.pubB64, theirIdPub: idA.pubB64,
  });
  assert.strictEqual(sessA.sas, sessB.sas, 'honest peers must derive identical SAS');
  assert.match(sessA.sas, /^\d{6}$/);

  const msgAB = new TextEncoder().encode('hello from A');
  const ctAB = await encryptFrame(sessA.sendKey, 0, msgAB);
  const ptAB = await decryptFrame(sessB.recvKey, 0, ctAB);
  assert.deepStrictEqual(ptAB, msgAB);

  const msgBA = new TextEncoder().encode('reply from B');
  const ctBA = await encryptFrame(sessB.sendKey, 0, msgBA);
  const ptBA = await decryptFrame(sessA.recvKey, 0, ctBA);
  assert.deepStrictEqual(ptBA, msgBA);

  // Reflection attack: A's own encrypted frame fed back into A's recvKey must fail.
  await assert.rejects(() => decryptFrame(sessA.recvKey, 0, ctAB), 'reflection must fail with directional keys');

  // Replay / reordering: frame seq 0 presented as seq 1 must fail.
  await assert.rejects(() => decryptFrame(sessB.recvKey, 1, ctAB), /unexpected frame sequence/);

  // Tampered ciphertext must fail AES-GCM authentication.
  const tampered = new Uint8Array(ctAB.slice(0));
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() => decryptFrame(sessB.recvKey, 0, tampered.buffer));

  console.log('✓ directional AES-GCM, counter nonces, anti-reflection & anti-replay');
}

// 2. TOFU key-substitution attack: a malicious relay keeps pubA and pubB intact
//    but swaps Alice's (idPubA, sigA) with Mallory's (idPubM, Sign(idPrivM, pubA)).
//    Even though verifySessionKey(idPubM, sigM, pubA) passes, SAS and keys MUST
//    diverge because both idPubs are bound into the salt/SAS transcript.
{
  const [kpA, kpB, idA, idB, idM] = await Promise.all([
    generateKeyPair(), generateKeyPair(), makeIdentity(), makeIdentity(), makeIdentity(),
  ]);
  const [pubA, pubB] = await Promise.all([exportPublicKey(kpA), exportPublicKey(kpB)]);
  const forgedSigM = await signSessionKey(idM, pubA);
  assert.strictEqual(await verifySessionKey(idM.pubB64, forgedSigM, pubA), true);

  const sessA = await deriveSession(kpA, pubA, pubB, {
    initiator: true, myIdPub: idA.pubB64, theirIdPub: idB.pubB64,
  });
  const sessB = await deriveSession(kpB, pubB, pubA, {
    initiator: false, myIdPub: idB.pubB64, theirIdPub: idM.pubB64,
  });

  // Keys must not match even in the 1-in-1,000,000 event of a 6-digit SAS collision.
  const ct = await encryptFrame(sessA.sendKey, 0, new TextEncoder().encode('secret'));
  await assert.rejects(() => decryptFrame(sessB.recvKey, 0, ct), 'identity substitution must break session keys');
  assert.notStrictEqual(sessA.sas, sessB.sas, 'identity substitution must alter SAS');
  console.log('✓ TOFU identity-substitution attack breaks both SAS and session keys');
}

console.log('\nCRYPTO TESTS PASSED');
