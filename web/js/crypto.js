// End-to-end crypto for LanBeam sessions.
//
// Each session uses an ephemeral ECDH P-256 exchange. The shared secret is
// stretched with HKDF-SHA-256 into an AES-256-GCM key that encrypts every
// data-channel frame. A 6-digit short-authentication-string derived from
// both public keys lets users detect a man-in-the-middle at the (untrusted)
// signaling relay.

const HKDF_INFO = new TextEncoder().encode('lanbeam-v1');
const IV_BYTES = 12;

export async function generateKeyPair() {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function exportPublicKey(keyPair) {
  const raw = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  return bytesToBase64(new Uint8Array(raw));
}

// Derives the AES-GCM session key and the verification code from our
// keypair and the peer's base64 raw public key.
export async function deriveSession(keyPair, myPubB64, theirPubB64) {
  const theirPub = await crypto.subtle.importKey(
    'raw', base64ToBytes(theirPubB64),
    { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const secret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: theirPub }, keyPair.privateKey, 256,
  );

  // Salt binds the key to this exact pair of public keys, ordered
  // deterministically so both sides compute the same value.
  const [a, b] = sortPair(base64ToBytes(myPubB64), base64ToBytes(theirPubB64));
  const salt = await crypto.subtle.digest('SHA-256', concat(a, b));

  const hkdfKey = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false, ['encrypt', 'decrypt'],
  );

  const sasBytes = new Uint8Array(salt);
  const sasNum = new DataView(sasBytes.buffer).getUint32(0) % 1_000_000;
  const sas = String(sasNum).padStart(6, '0');

  return { key: aesKey, sas };
}

// Frame layout on the wire: 12-byte random IV followed by ciphertext.
export async function encryptFrame(key, plainBytes) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
  return concat(iv, new Uint8Array(ct)).buffer;
}

export async function decryptFrame(key, frameBuffer) {
  const frame = new Uint8Array(frameBuffer);
  if (frame.length <= IV_BYTES) throw new Error('frame too short');
  const iv = frame.subarray(0, IV_BYTES);
  const ct = frame.subarray(IV_BYTES);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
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
