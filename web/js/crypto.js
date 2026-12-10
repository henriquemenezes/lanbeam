// End-to-end crypto for LanBeam sessions.
//
// Each session uses an ephemeral ECDH P-256 exchange. The shared secret is
// stretched with HKDF-SHA-256 into two directional AES-256-GCM keys (one per
// sender direction) with monotonic counter nonces, preventing reflection,
// replay, and reordering at the application layer. A 6-digit short
// authentication string derived from both ephemeral AND long-term identity
// public keys lets users detect both a MITM and identity-substitution attacks
// at the (untrusted) signaling relay.

const HKDF_INFO_INIT = new TextEncoder().encode('lanbeam-v2-init');
const HKDF_INFO_RESP = new TextEncoder().encode('lanbeam-v2-resp');
const IV_BYTES = 12;

export async function generateKeyPair() {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function exportPublicKey(keyPair) {
  const raw = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  return bytesToBase64(new Uint8Array(raw));
}

// Encodes one endpoint's public keys with explicit length prefixes so the
// transcript hash cannot suffer from boundary ambiguity.
function endpointTranscript(ephemeralPubB64, idPubB64) {
  const eph = base64ToBytes(ephemeralPubB64);
  const id = idPubB64 ? base64ToBytes(idPubB64) : new Uint8Array(0);
  const out = new Uint8Array(2 + eph.length + 2 + id.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, eph.length, false);
  out.set(eph, 2);
  view.setUint16(2 + eph.length, id.length, false);
  out.set(id, 4 + eph.length);
  return out;
}

// Derives directional AES-GCM session keys and the 6-digit verification code
// from our keypair, the peer's base64 raw public key, and both long-term
// identity keys (when present). Binding identity keys into the salt/SAS rules
// out key-substitution attacks against TOFU pinning.
export async function deriveSession(
  keyPair,
  myPubB64,
  theirPubB64,
  { initiator = true, myIdPub = null, theirIdPub = null } = {},
) {
  const theirPub = await crypto.subtle.importKey(
    'raw', base64ToBytes(theirPubB64),
    { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const secret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: theirPub }, keyPair.privateKey, 256,
  );

  // Salt binds keys and SAS to this exact pair of ephemeral + identity keys,
  // ordered deterministically so both sides compute the same value.
  const myEnd = endpointTranscript(myPubB64, myIdPub);
  const theirEnd = endpointTranscript(theirPubB64, theirIdPub);
  const [a, b] = sortPair(myEnd, theirEnd);
  const salt = await crypto.subtle.digest('SHA-256', concat(a, b));

  const hkdfKey = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const [initKey, respKey] = await Promise.all([
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO_INIT },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false, ['encrypt', 'decrypt'],
    ),
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO_RESP },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false, ['encrypt', 'decrypt'],
    ),
  ]);

  const sasBytes = new Uint8Array(salt);
  const sasNum = new DataView(sasBytes.buffer).getUint32(0) % 1_000_000;
  const sas = String(sasNum).padStart(6, '0');

  return {
    sendKey: initiator ? initKey : respKey,
    recvKey: initiator ? respKey : initKey,
    sas,
  };
}

// ---- long-term device identity (trust-on-first-use) -------------------------
//
// Each browser keeps a persistent ECDSA P-256 keypair in IndexedDB (private
// key non-extractable). Sessions sign their ephemeral ECDH public key with
// it, so once a user has verified the SAS against a device, its identity
// fingerprint can be pinned and later sessions auto-verify.

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('lanbeam', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(db, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction('kv').objectStore('kv').get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let cachedIdentityPromise = null;

// Loads (or creates) this browser's long-term identity. Cached per page so
// concurrent sessions never race to overwrite the key, and the IDB handle is
// closed immediately after use. Returns { keyPair, pubB64 } or null when
// persistent storage is unavailable — callers then fall back to per-session
// SAS verification.
export function deviceIdentity() {
  if (!cachedIdentityPromise) {
    cachedIdentityPromise = loadOrCreateIdentity().then((id) => {
      if (!id) cachedIdentityPromise = null;
      return id;
    });
  }
  return cachedIdentityPromise;
}

async function loadOrCreateIdentity() {
  let db = null;
  try {
    db = await idbOpen();
    let keyPair = await idbGet(db, 'identity');
    if (!keyPair) {
      keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'],
      );
      await idbPut(db, 'identity', keyPair);
    }
    const raw = await crypto.subtle.exportKey('raw', keyPair.publicKey);
    return { keyPair, pubB64: bytesToBase64(new Uint8Array(raw)) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// Signs the session's ephemeral public key with the device identity.
export async function signSessionKey(identity, ephemeralPubB64) {
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    identity.keyPair.privateKey,
    base64ToBytes(ephemeralPubB64),
  );
  return bytesToBase64(new Uint8Array(sig));
}

// Verifies a peer's signature over its ephemeral public key.
export async function verifySessionKey(idPubB64, sigB64, ephemeralPubB64) {
  try {
    const idPub = await crypto.subtle.importKey(
      'raw', base64ToBytes(idPubB64),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      idPub, base64ToBytes(sigB64), base64ToBytes(ephemeralPubB64),
    );
  } catch {
    return false;
  }
}

// Hex SHA-256 fingerprint of an identity public key — the value pinned in
// the trusted-devices store.
export async function fingerprintOf(idPubB64) {
  const digest = await crypto.subtle.digest('SHA-256', base64ToBytes(idPubB64));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Builds a 12-byte GCM nonce from a monotonic frame sequence number:
// 4 zero bytes followed by the 64-bit big-endian counter.
function seqNonce(seq) {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error('invalid frame sequence');
  }
  const iv = new Uint8Array(IV_BYTES);
  const view = new DataView(iv.buffer);
  view.setUint32(4, Math.floor(seq / 0x100000000), false);
  view.setUint32(8, seq >>> 0, false);
  return iv;
}

// Frame layout on the wire: 12-byte counter IV followed by AES-GCM ciphertext
// (with the IV also bound as additionalData).
export async function encryptFrame(key, seq, plainBytes) {
  const iv = seqNonce(seq);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: iv },
    key,
    plainBytes,
  );
  return concat(iv, new Uint8Array(ct)).buffer;
}

export async function decryptFrame(key, expectedSeq, frameBuffer) {
  const frame = new Uint8Array(frameBuffer);
  if (frame.length <= IV_BYTES) throw new Error('frame too short');
  const iv = frame.subarray(0, IV_BYTES);
  const want = seqNonce(expectedSeq);
  for (let i = 0; i < IV_BYTES; i++) {
    if (iv[i] !== want[i]) throw new Error('unexpected frame sequence');
  }
  const ct = frame.subarray(IV_BYTES);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: iv },
    key,
    ct,
  );
  return new Uint8Array(plain);
}

function sortPair(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? [a, b] : [b, a];
  }
  return a.length <= b.length ? [a, b] : [b, a];
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
