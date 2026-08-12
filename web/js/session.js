// A Session is one 1-to-1 encrypted link with a peer: an RTCPeerConnection
// with a single ordered data channel, an app-layer AES-GCM envelope on every
// frame, and a small protocol for text messages and file transfers.
//
// Frame plaintext layout: 1 type byte + body.
//   0x01  UTF-8 JSON control/message: {t:"text"|"file-offer"|"file-accept"|
//         "file-decline"|"file-done"|"file-cancel", ...}
//   0x02  raw file chunk bytes (transfers are strictly sequential)

import {
  generateKeyPair, exportPublicKey, deriveSession, encryptFrame, decryptFrame,
  deviceIdentity, signSessionKey, verifySessionKey, fingerprintOf,
} from './crypto.js';

const CHUNK_SIZE = 16 * 1024;          // safe across all target browsers
const HIGH_WATER = 1 << 20;            // pause sending above 1 MiB buffered
const LOW_WATER = 512 * 1024;          // resume below 512 KiB
const FRAME_JSON = 0x01;
const FRAME_CHUNK = 0x02;

// No STUN/TURN: on a LAN, host (mDNS) candidates are sufficient and no
// external server is ever contacted.
const RTC_CONFIG = { iceServers: [] };

// Wording for the peer's refusal, so the caller learns why nothing opened.
function declineText(name, reason) {
  switch (reason) {
    case 'busy': return `${name} is connected to another device`;
    case 'timeout': return `${name} did not answer`;
    default: return `${name} declined the connection`;
  }
}

export class Session extends EventTarget {
  peer;                   // PeerInfo of the remote side
  initiator;              // true when we dialed (we own the offer)
  sas = null;             // 6-digit verification code, set once keys derive
  peerFingerprint = null; // hex fingerprint of the peer's long-term identity (TOFU)
  state = 'connecting';   // connecting | open | closed

  #signaling;
  #pc;
  #channel = null;
  #keyPair = null;
  #myPub = null;
  #identity = null;
  #aesKey = null;
  #recvQueue = Promise.resolve(); // serializes async decrypt per message order
  #incoming = null;   // { meta, chunks: [], received, started, writer }
  #outgoing = null;   // { file, meta, gate, cancelled }
  // Remote candidates that arrive (via a concurrent, unawaited handleSignal
  // call — see main.js) before setRemoteDescription has actually run: adding
  // them immediately would reject since the peer connection has no remote
  // description yet. Queued here and flushed right after it's set, same as
  // any other trickle-ICE implementation guards this race.
  #pendingCandidates = [];

  constructor(signaling, peerInfo, initiator) {
    super();
    this.#signaling = signaling;
    this.peer = peerInfo;
    this.initiator = initiator;
    this.#pc = new RTCPeerConnection(RTC_CONFIG);

    this.#pc.onicecandidate = (e) => {
      if (e.candidate) this.#send({ kind: 'ice', cand: e.candidate.toJSON() });
    };
    this.#pc.onconnectionstatechange = () => {
      const s = this.#pc.connectionState;
      if (s === 'failed' || s === 'disconnected' || s === 'closed') {
        this.close(s === 'failed' ? 'Connection failed' : 'Peer disconnected');
      }
    };

    if (initiator) {
      this.#attachChannel(this.#pc.createDataChannel('beam', { ordered: true }));
    } else {
      this.#pc.ondatachannel = (e) => this.#attachChannel(e.channel);
    }
  }

  async start() {
    this.#keyPair = await generateKeyPair();
    this.#myPub = await exportPublicKey(this.#keyPair);
    this.#identity = await deviceIdentity(); // null when storage is unavailable
    if (this.initiator) {
      const offer = await this.#pc.createOffer();
      await this.#pc.setLocalDescription(offer);
      await this.#send({ kind: 'offer', sdp: this.#pc.localDescription.sdp, pub: this.#myPub, ...(await this.#identityFields()) });
    }
  }

  // TOFU: the long-term identity key signs the ephemeral session key, so a
  // peer that pinned our fingerprint can recognize us across sessions.
  async #identityFields() {
    if (!this.#identity) return {};
    return {
      idPub: this.#identity.pubB64,
      sig: await signSessionKey(this.#identity, this.#myPub),
    };
  }

  // Handles a relayed signaling message from our peer.
  async handleSignal(data) {
    try {
      switch (data.kind) {
        case 'offer': {
          await this.#deriveKey(data);
          await this.#pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
          await this.#flushPendingCandidates();
          const answer = await this.#pc.createAnswer();
          await this.#pc.setLocalDescription(answer);
          await this.#send({ kind: 'answer', sdp: this.#pc.localDescription.sdp, pub: this.#myPub, ...(await this.#identityFields()) });
          break;
        }
        case 'answer':
          await this.#deriveKey(data);
          await this.#pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          await this.#flushPendingCandidates();
          break;
        case 'ice':
          // handleSignal calls race each other (main.js fires them without
          // awaiting): a candidate can arrive while an 'offer'/'answer' call
          // is still mid-flight (crypto derivation is async and, on some
          // browsers — notably iOS WebKit — measurably slow). Adding it
          // straight away would silently fail with no remote description
          // set yet, permanently losing the candidate. Queue until one is.
          if (this.#pc.remoteDescription) {
            await this.#pc.addIceCandidate(data.cand).catch(() => {});
          } else {
            this.#pendingCandidates.push(data.cand);
          }
          break;
        case 'decline':
          // The other side was asked to accept this connection and said no
          // (or never answered). Nothing was ever established.
          this.close(declineText(this.peer.name, data.reason), { notifyPeer: false });
          break;
        case 'bye':
          this.close('Peer left the session');
          break;
      }
    } catch (err) {
      console.error('signal handling failed', err);
      this.close('Secure setup failed');
    }
  }

  async sendText(body) {
    await this.#sendJSON({ t: 'text', body });
  }

  // Sends one file; resolves when fully transmitted or rejects on
  // decline/cancel. Only one outgoing transfer runs at a time — callers
  // queue additional files behind the returned promise.
  async sendFile(file) {
    if (this.#outgoing) throw new Error('transfer already in progress');
    const meta = {
      id: Math.random().toString(36).slice(2, 10),
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
    };
    const gate = {};
    gate.promise = new Promise((res, rej) => { gate.resolve = res; gate.reject = rej; });
    this.#outgoing = { file, meta, gate };

    await this.#sendJSON({ t: 'file-offer', ...meta });
    this.#emit('transfer', { dir: 'out', meta, phase: 'waiting' });

    try {
      await gate.promise; // peer accepted
      await this.#pumpFile(file, meta);
      await this.#sendJSON({ t: 'file-done', id: meta.id });
      this.#emit('transfer', { dir: 'out', meta, phase: 'done' });
    } finally {
      this.#outgoing = null;
    }
  }

  // writer, when given, is a WritableStream sink (File System Access API):
  // chunks stream straight to disk instead of assembling a Blob in RAM.
  respondToOffer(accept, writer = null) {
    if (!this.#incoming || this.#incoming.started) return;
    if (accept) {
      this.#incoming.started = true;
      this.#incoming.writer = writer;
      this.#sendJSON({ t: 'file-accept', id: this.#incoming.meta.id }).catch(() => {});
      this.#emit('transfer', { dir: 'in', meta: this.#incoming.meta, phase: 'receiving', received: 0 });
    } else {
      this.#sendJSON({ t: 'file-decline', id: this.#incoming.meta.id }).catch(() => {});
      this.#incoming = null;
    }
  }

  // Receiver-side cancel of the transfer in progress: tells the sender to
  // stop pumping and discards everything received so far.
  cancelIncoming() {
    const inc = this.#incoming;
    if (!inc || !inc.started) return;
    this.#sendJSON({ t: 'file-cancel', id: inc.meta.id }).catch(() => {});
    this.#abortIncoming();
    this.#emit('transfer', { dir: 'in', meta: inc.meta, phase: 'cancelled' });
  }

  // Sender-side cancel: interrupts the pump loop (or the accept wait) and
  // tells the receiver to discard its partial data.
  cancelOutgoing() {
    const out = this.#outgoing;
    if (!out || out.cancelled) return;
    out.cancelled = true;
    this.#sendJSON({ t: 'file-cancel', id: out.meta.id }).catch(() => {});
    out.gate.reject(new Error('cancelled')); // no-op if already accepted
  }

  // Hands over the signals this session buffered but never applied, so a
  // replacement session for the same peer (the glare tie-break in main.js
  // drops one of two crossing offers) resumes where this one left off
  // instead of losing candidates that already arrived.
  takePendingSignals() {
    const queued = this.#pendingCandidates.map((cand) => ({ kind: 'ice', cand }));
    this.#pendingCandidates = [];
    return queued;
  }

  // notifyPeer: false leaves the remote side untouched — used when this
  // session is being replaced by another one with the same peer, where a
  // 'bye' would tear down the very connection that replaces it.
  close(reason = 'Session closed', { notifyPeer = true } = {}) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.#outgoing) this.#outgoing.gate.reject(new Error(reason));
    this.#abortIncoming();
    if (notifyPeer) this.#signaling.send(this.peer.id, { kind: 'bye' }).catch(() => {});
    try { this.#channel?.close(); } catch { /* already closed */ }
    try { this.#pc.close(); } catch { /* already closed */ }
    this.#emit('closed', { reason });
  }

  // ---- internals ----------------------------------------------------------

  async #deriveKey({ pub: theirPub, idPub, sig }) {
    if (idPub && sig) {
      // A forged signature means someone is splicing identities — abort.
      if (!(await verifySessionKey(idPub, sig, theirPub))) {
        throw new Error('peer identity signature invalid');
      }
      this.peerFingerprint = await fingerprintOf(idPub);
    }
    const { key, sas } = await deriveSession(this.#keyPair, this.#myPub, theirPub);
    this.#aesKey = key;
    this.sas = sas;
    this.#maybeOpen();
  }

  async #flushPendingCandidates() {
    const queued = this.#pendingCandidates;
    this.#pendingCandidates = [];
    for (const cand of queued) {
      await this.#pc.addIceCandidate(cand).catch(() => {});
    }
  }

  #attachChannel(channel) {
    this.#channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = () => this.#maybeOpen();
    channel.onclose = () => this.close('Channel closed');
    channel.onmessage = (e) => {
      // Chain onto the queue so decrypted frames are processed in order.
      this.#recvQueue = this.#recvQueue
        .then(() => this.#onFrame(e.data))
        .catch((err) => {
          console.error('frame processing failed', err);
          this.close('Decryption error');
        });
    };
  }

  #maybeOpen() {
    if (this.state === 'connecting' && this.#aesKey && this.#channel?.readyState === 'open') {
      this.state = 'open';
      this.#emit('open', { sas: this.sas, fingerprint: this.peerFingerprint });
    }
  }

  async #onFrame(buffer) {
    if (!this.#aesKey || this.state === 'closed') return;
    const plain = await decryptFrame(this.#aesKey, buffer);
    const type = plain[0];
    const body = plain.subarray(1);
    if (type === FRAME_JSON) {
      await this.#onControl(JSON.parse(new TextDecoder().decode(body)));
    } else if (type === FRAME_CHUNK) {
      await this.#onChunk(body);
    }
  }

  #onControl(msg) {
    switch (msg.t) {
      case 'text':
        this.#emit('text', { body: String(msg.body ?? '') });
        break;
      case 'file-offer':
        if (this.#incoming) { // busy: one transfer at a time
          this.#sendJSON({ t: 'file-decline', id: msg.id });
          return;
        }
        this.#incoming = {
          meta: { id: msg.id, name: String(msg.name ?? 'file'), size: Number(msg.size) || 0, mime: String(msg.mime ?? '') },
          chunks: [],
          received: 0,
          started: false,
          writer: null,
        };
        this.#emit('file-offer', { meta: this.#incoming.meta });
        break;
      case 'file-accept':
        if (this.#outgoing?.meta.id === msg.id) this.#outgoing.gate.resolve();
        break;
      case 'file-decline':
        if (this.#outgoing?.meta.id === msg.id) {
          this.#outgoing.gate.reject(new Error('declined'));
        }
        break;
      case 'file-done':
        return this.#finishIncoming(msg.id);
      case 'file-cancel':
        if (this.#incoming?.meta.id === msg.id) {
          this.#abortIncoming();
          this.#emit('transfer', { dir: 'in', meta: null, phase: 'cancelled' });
        }
        if (this.#outgoing?.meta.id === msg.id && !this.#outgoing.cancelled) {
          this.#outgoing.cancelled = true; // pump loop checks this each chunk
          this.#outgoing.gate.reject(new Error('cancelled'));
        }
        break;
    }
  }

  async #onChunk(bytes) {
    const inc = this.#incoming;
    if (!inc || !inc.started) return;
    inc.received += bytes.length;
    if (inc.writer) {
      try {
        // Copy: the subarray view aliases the decrypted frame buffer.
        await inc.writer.write(bytes.slice());
      } catch {
        this.cancelIncoming(); // disk write failed; keep the session alive
        return;
      }
    } else {
      inc.chunks.push(bytes.slice());
    }
    this.#emit('transfer', { dir: 'in', meta: inc.meta, phase: 'receiving', received: inc.received });
  }

  async #finishIncoming(id) {
    const inc = this.#incoming;
    if (!inc || inc.meta.id !== id) return;
    this.#incoming = null;
    if (inc.writer) {
      try {
        await inc.writer.close();
      } catch {
        this.#emit('transfer', { dir: 'in', meta: inc.meta, phase: 'cancelled' });
        return;
      }
      this.#emit('file', { meta: inc.meta, blob: null });
    } else {
      const blob = new Blob(inc.chunks, { type: inc.meta.mime || 'application/octet-stream' });
      this.#emit('file', { meta: inc.meta, blob });
    }
  }

  // Drops the in-flight incoming transfer, aborting its disk writer (which
  // deletes the partial file) or releasing the RAM chunks.
  #abortIncoming() {
    const inc = this.#incoming;
    this.#incoming = null;
    inc?.writer?.abort().catch(() => {});
  }

  async #pumpFile(file, meta) {
    let offset = 0;
    let sent = 0;
    while (offset < file.size) {
      if (this.state === 'closed') throw new Error('session closed');
      if (this.#outgoing?.cancelled) throw new Error('cancelled');
      const slice = file.slice(offset, offset + CHUNK_SIZE);
      const bytes = new Uint8Array(await slice.arrayBuffer());
      await this.#sendFrame(FRAME_CHUNK, bytes);
      offset += bytes.length;
      sent += bytes.length;
      this.#emit('transfer', { dir: 'out', meta, phase: 'sending', sent });
      if (this.#channel.bufferedAmount > HIGH_WATER) {
        await this.#drain();
      }
    }
  }

  #drain() {
    return new Promise((resolve) => {
      const ch = this.#channel;
      const done = () => { ch.removeEventListener('bufferedamountlow', done); resolve(); };
      ch.addEventListener('bufferedamountlow', done);
      // Fallback poll in case the event never fires (e.g. channel closing).
      const timer = setInterval(() => {
        if (!ch || ch.readyState !== 'open' || ch.bufferedAmount <= LOW_WATER) {
          clearInterval(timer);
          done();
        }
      }, 200);
    });
  }

  async #sendJSON(obj) {
    const body = new TextEncoder().encode(JSON.stringify(obj));
    await this.#sendFrame(FRAME_JSON, body);
  }

  async #sendFrame(type, bodyBytes) {
    if (this.state === 'closed' || this.#channel?.readyState !== 'open') {
      throw new Error('channel not open');
    }
    const plain = new Uint8Array(1 + bodyBytes.length);
    plain[0] = type;
    plain.set(bodyBytes, 1);
    this.#channel.send(await encryptFrame(this.#aesKey, plain));
  }

  async #send(data) {
    const ok = await this.#signaling.send(this.peer.id, data);
    if (!ok && this.state !== 'closed') this.close('Peer unreachable');
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
