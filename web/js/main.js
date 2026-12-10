// Orchestration: wires signaling, sessions, and UI together.
//
// Session policy (strictly 1-to-1): at most one active session. Clicking a
// peer initiates; an incoming offer opens nothing until the user accepts an
// explicit request dialog, and crossing offers (both sides dialed at once)
// settle through a deterministic tie-break instead of prompting.

import { Signaling } from './signaling.js';
import { Session } from './session.js';
import { verifySessionKey, fingerprintOf } from './crypto.js';
import * as ui from './ui.js';

const signaling = new Signaling();

let peers = new Map(); // id -> PeerInfo
let session = null;    // active Session or null
let sasConfirmed = false; // user attested the SAS matches; gates sending and incoming content
let preSasQueue = [];  // incoming text/file-offer events held until SAS is confirmed
let sendQueue = Promise.resolve(); // serializes outgoing file transfers

// The peer whose connection request is on screen right now. An incoming offer
// is held here — unanswered, with no RTCPeerConnection built — until the user
// decides, so a stranger on the LAN cannot make a panel pop open by itself.
let pendingRequest = null;

// ICE candidates the relay delivers before the offer that starts their
// session: each signal is its own independent HTTP round trip (no ordering
// guarantee against each other), and onicecandidate can fire — and reach the
// relay — before the slower, crypto-signing offer send does. Buffered per
// sender and replayed once openSession() creates the session, instead of
// being silently dropped for lack of anywhere to put them.
const pendingSignals = new Map(); // fromId -> array of queued signal data

if (!window.isSecureContext || !crypto?.subtle) {
  ui.setStatus('error', 'Needs HTTPS');
  ui.toast('This page must be opened over HTTPS (or on localhost) for encryption to work.', 'error');
  throw new Error('insecure context');
}

// ---- signaling events -------------------------------------------------------

signaling.addEventListener('welcome', (e) => {
  const { self, peers: list, resumed } = e.detail;
  peers = new Map(list.map((p) => [p.id, p]));
  ui.setStatus('online', 'Ready');
  ui.renderSelf(self);
  restorePreferredName();
  if (session && !resumed && session.state !== 'open') {
    // Reconnected past the grace window with a fresh identity: signals for
    // the mid-handshake session address an id that no longer exists.
    teardownSession('Connection lost');
  }
  refreshPeers();
});

signaling.addEventListener('peer-joined', (e) => {
  peers.set(e.detail.id, e.detail);
  refreshPeers();
});

signaling.addEventListener('peer-renamed', (e) => {
  const { id, name } = e.detail;
  const peer = peers.get(id);
  if (!peer) return;
  peer.name = name; // an active Session holds this same PeerInfo object
  refreshPeers();
  if (session?.peer.id === id) ui.setSessionPeerName(name);
});

signaling.addEventListener('peer-left', (e) => {
  const peer = peers.get(e.detail.id);
  peers.delete(e.detail.id);
  pendingSignals.delete(e.detail.id);
  if (pendingRequest === e.detail.id) {
    pendingRequest = null;
    ui.closeConnectRequest('gone');
  }
  refreshPeers();
  if (session && session.peer.id === e.detail.id && session.state !== 'open') {
    // Signaling-level departure only matters before the P2P link is up;
    // an established data channel keeps working without the relay.
    session.close(`${peer?.name ?? 'Peer'} left`);
  }
});

signaling.addEventListener('down', () => {
  ui.setStatus('connecting', 'Reconnecting…');
});

signaling.addEventListener('signal', async (e) => {
  const { from, data } = e.detail ?? {};
  if (!data || typeof data !== 'object') return;
  const peer = peers.get(from);

  if (session && session.peer.id === from) {
    if (data.kind === 'offer' && session.initiator && session.state === 'connecting' && peer) {
      await resolveGlare(peer, data);
      return;
    }
    session.handleSignal(data);
    return;
  }

  // The caller gave up while their request was still on our screen.
  if (pendingRequest === from && data.kind === 'bye') {
    pendingRequest = null;
    ui.closeConnectRequest('gone');
    return;
  }

  if (data.kind !== 'offer') {
    // No session yet for this sender — most likely one of their ICE
    // candidates raced ahead of their offer (each signal is an independent,
    // unordered HTTP round trip), or trickled in while their request dialog
    // is still open. Hold onto it; openSession() replays the backlog once
    // the call is accepted. Capped so a stray flood for a call we'll never
    // answer can't grow unbounded.
    if (data.kind === 'ice') {
      const queued = pendingSignals.get(from) ?? [];
      if (queued.length < 32) queued.push(data);
      pendingSignals.set(from, queued);
    }
    return;
  }
  if (!peer) return;

  // One session and one request at a time; anyone else is turned away right
  // away rather than left waiting for a timeout.
  if (session || pendingRequest) {
    await signaling.send(from, { kind: 'decline', reason: 'busy' });
    pendingSignals.delete(from);
    return;
  }
  await requestSession(peer, data);
});

// Both sides dialed each other at the same time, so consent is mutual and
// neither side prompts. A deterministic tie-break on peer id decides who
// answers: the lower id keeps its own offer (and gets an answer back), the
// higher id abandons its offer and answers theirs instead. The abandoned
// session must not send 'bye' — that would tear down the very connection
// replacing it — and hands over the candidates it already buffered.
async function resolveGlare(peer, offer) {
  if (signaling.self.id < peer.id) return;
  const carried = session.takePendingSignals();
  teardownSession('Superseded by incoming call', { notifyPeer: false });
  if (carried.length) {
    pendingSignals.set(peer.id, [...(pendingSignals.get(peer.id) ?? []), ...carried]);
  }
  await openSession(peer, false, offer);
}

// Asks the user whether to let this peer in, and only then builds the
// session. Declining costs the caller a clear answer instead of a silent
// timeout.
async function requestSession(peer, offer) {
  pendingRequest = peer.id;
  let outcome;
  try {
    const trusted = await offerIsTrusted(offer);
    // Caller may have vanished, cancelled, or we may have started a session
    // while verifying the identity signature above.
    if (pendingRequest !== peer.id || !peers.has(peer.id)) return;
    if (session) {
      pendingSignals.delete(peer.id);
      await signaling.send(peer.id, { kind: 'decline', reason: 'busy' });
      return;
    }
    outcome = await ui.askConnectRequest(peer, { trusted });
  } finally {
    if (pendingRequest === peer.id) pendingRequest = null;
  }

  if (outcome === 'accept' && !session && peers.has(peer.id)) {
    await openSession(peer, false, offer);
    return;
  }
  pendingSignals.delete(peer.id);
  if (!peers.has(peer.id)) return; // they left; nothing to answer
  if (outcome === 'gone') return;  // they hung up first
  await signaling.send(peer.id, { kind: 'decline', reason: session ? 'busy' : outcome });
  if (outcome === 'timeout') {
    ui.toast(`Missed a connection request from ${peer.name}`, 'info');
  }
}

// Whether the offer carries a long-term identity we already verified (TOFU),
// so the request dialog can say whether this is a first encounter. The
// signature is checked first — an unverified identity claim would let anyone
// borrow the badge. It stays advisory: the SAS ceremony inside the session is
// what actually authenticates the peer.
async function offerIsTrusted(offer) {
  if (!offer.idPub || !offer.sig || !offer.pub) return false;
  try {
    if (!(await verifySessionKey(offer.idPub, offer.sig, offer.pub))) return false;
    return isTrustedDevice(await fingerprintOf(offer.idPub));
  } catch {
    return false;
  }
}

// ---- session lifecycle ------------------------------------------------------

async function openSession(peer, initiator, firstSignal = null) {
  const s = new Session(signaling, peer, initiator);
  session = s;
  sasConfirmed = false;
  preSasQueue = [];
  incomingItem = null;
  ui.showSessionView(peer, { initiator });

  const flushPreSas = () => {
    const queued = preSasQueue;
    preSasQueue = [];
    for (const ev of queued) {
      if (session !== s || s.state !== 'open') return;
      if (ev.type === 'text') ui.addTextItem('in', ev.body);
      else if (ev.type === 'file-offer') handleFileOffer(s, peer, ev.meta);
    }
  };

  s.addEventListener('open', (e) => {
    if (session !== s) return;
    const { sas, fingerprint } = e.detail;
    const trusted = fingerprint !== null && isTrustedDevice(fingerprint);
    if (trusted) sasConfirmed = true;
    ui.markSessionOpen(sas, {
      trusted,
      onConfirm: () => {
        if (session !== s) return;
        sasConfirmed = true;
        if (fingerprint) rememberTrustedDevice(fingerprint);
        flushPreSas();
      },
      onMismatch: () => {
        if (session !== s) return;
        teardownSession('Security codes did not match');
        ui.showPeersView();
        ui.toast('Codes differ: the connection is not trustworthy and was closed.', 'error');
      },
    });
    if (trusted) flushPreSas();
    ui.toast(trusted
      ? `Secure channel with ${peer.name} — device verified earlier`
      : `Secure channel with ${peer.name} — confirm the code to start sharing`);
  });

  s.addEventListener('closed', (e) => {
    if (session === s) {
      session = null;
      sasConfirmed = false;
      preSasQueue = [];
      incomingItem = null;
      ui.showPeersView();
      ui.toast(e.detail.reason, 'info');
    }
  });

  s.addEventListener('text', (e) => {
    if (session !== s) return;
    if (!sasConfirmed) {
      if (preSasQueue.length < 64) preSasQueue.push({ type: 'text', body: e.detail.body });
      return;
    }
    ui.addTextItem('in', e.detail.body);
  });

  s.addEventListener('file-offer', (e) => {
    if (session !== s) return;
    if (!sasConfirmed) {
      if (preSasQueue.length < 64) preSasQueue.push({ type: 'file-offer', meta: e.detail.meta });
      return;
    }
    handleFileOffer(s, peer, e.detail.meta);
  });

  s.addEventListener('transfer', (e) => {
    if (session !== s) return;
    const { dir, phase, received, sent, pending, reason, meta } = e.detail;
    if (dir === 'in') {
      if (phase === 'receiving' && incomingItem) incomingItem.progress(received ?? 0);
      if (phase === 'cancelled') {
        if (pending) {
          preSasQueue = preSasQueue.filter((ev) => !(ev.type === 'file-offer' && ev.meta.id === meta?.id));
          ui.closeFileOffer();
        }
        if (incomingItem) {
          incomingItem.fail(reason || 'Cancelled');
          incomingItem = null;
        }
      }
    } else if (dir === 'out' && outgoingItem && phase === 'sending') {
      outgoingItem.progress(sent ?? 0);
    }
  });

  s.addEventListener('file', (e) => {
    if (session !== s) return;
    if (incomingItem) {
      incomingItem.finish(e.detail.blob);
      incomingItem = null;
    }
    ui.toast(`Received ${e.detail.meta.name}`, 'success');
  });

  await s.start();
  if (session !== s || s.state === 'closed') return;
  if (firstSignal) await s.handleSignal(firstSignal);
  if (session !== s || s.state === 'closed') return;

  // Replay any candidates that arrived (and were buffered) before this
  // session existed to receive them.
  const queued = pendingSignals.get(peer.id);
  if (queued) {
    pendingSignals.delete(peer.id);
    for (const data of queued) {
      if (session !== s || s.state === 'closed') return;
      await s.handleSignal(data);
    }
  }
}

async function handleFileOffer(s, peer, meta) {
  // Small files assemble in RAM and auto-download; big ones stream straight
  // to disk (File System Access API) so size is bounded by disk, not RAM.
  const STREAM_THRESHOLD = 256 * 1024 * 1024;
  const wantStream = 'showSaveFilePicker' in window && meta.size > STREAM_THRESHOLD;
  // Without streaming, the whole file is assembled in RAM; warn from 1 GiB.
  const warning = !wantStream && meta.size > 1 << 30
    ? `This browser keeps the whole file in memory while receiving — ${ui.formatBytes(meta.size)} may crash the tab.`
    : '';
  const accept = await ui.askFileOffer(peer.name, meta, warning);
  if (session !== s || s.state !== 'open') return;

  let writer = null;
  if (accept && wantStream) {
    // Still inside the accept-click user gesture, so the picker may open.
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: meta.name });
      writer = await handle.createWritable();
    } catch (err) {
      if (err?.name === 'AbortError') { // user closed the picker: decline
        s.respondToOffer(false);
        return;
      }
      writer = null; // picker unavailable; fall back to in-RAM Blob
    }
    if (session !== s || s.state !== 'open') {
      writer?.abort().catch(() => {});
      return;
    }
  }
  const applied = s.respondToOffer(accept, writer);
  if (!applied) {
    writer?.abort().catch(() => {});
    return;
  }
  if (accept) {
    incomingItem = ui.addFileItem('in', meta, () => s.cancelIncoming());
  }
}

// ---- trusted devices (TOFU) -------------------------------------------------
// Fingerprints of long-term identity keys whose SAS the user confirmed once.
// A pinned device auto-verifies later sessions; anyone else still gets the
// explicit SAS gate. Cleared along with the rest of site data.

const TRUST_KEY = 'lanbeam-trusted';

function trustedDevices() {
  try {
    return JSON.parse(localStorage.getItem(TRUST_KEY)) ?? {};
  } catch {
    return {};
  }
}

function isTrustedDevice(fingerprint) {
  return Boolean(trustedDevices()[fingerprint]);
}

function rememberTrustedDevice(fingerprint) {
  try {
    const all = trustedDevices();
    all[fingerprint] = { verifiedAt: Date.now() };
    localStorage.setItem(TRUST_KEY, JSON.stringify(all));
  } catch { /* storage full/blocked: trust stays per-session */ }
}

// ---- device name ------------------------------------------------------------
// The name the user picked is remembered locally and re-claimed after every
// reconnect that hands out a fresh identity. Uniqueness belongs to the
// server — it is the only party that can see the whole network — so the
// client never guesses whether a name is available, it asks.

const NAME_KEY = 'lanbeam-name';
const MAX_NAME_LENGTH = 24; // mirrors MaxNameRunes in internal/signal/names.go

let preferredName = readPreferredName();
let nameConflictReported = false;

function readPreferredName() {
  try {
    return localStorage.getItem(NAME_KEY) || null;
  } catch {
    return null; // storage blocked: the name simply lasts one page load
  }
}

// Characters that render as nothing (or as a direction switch) in a peer
// card: they would let one device pose as a pixel-perfect twin of another.
// Mirrors Go's unicode.IsControl (Cc) and unicode.Cf in internal/signal/names.go.
function hasHiddenChars(name) {
  return /[\p{Cc}\p{Cf}]/u.test(name);
}

// Local mirror of the server's format rules, so an obviously unusable name is
// rejected without a round trip. The server remains authoritative.
function checkNameFormat(raw) {
  const name = raw.trim().replace(/\s+/gu, ' ');
  if (!name) return { error: 'Type a name.' };
  if ([...name].length > MAX_NAME_LENGTH) {
    return { error: `Use at most ${MAX_NAME_LENGTH} characters.` };
  }
  // Control, zero-width and bidi characters: invisible in a peer card, which
  // makes them a cheap way to impersonate another device's name.
  if (hasHiddenChars(name)) {
    return { error: 'Remove invisible or control characters.' };
  }
  return { name };
}

// Claims a name for this device. Resolves { ok } or { ok: false, error } with
// a message the rename dialog shows under the field.
async function claimName(raw) {
  const { name, error } = checkNameFormat(raw);
  if (error) return { ok: false, error };
  const res = await signaling.rename(name);
  if (!res.ok) return res;
  preferredName = res.name;
  try {
    localStorage.setItem(NAME_KEY, res.name);
  } catch { /* not persisted; the name still applies to this session */ }
  ui.renderSelf(signaling.self);
  ui.toast(`Other devices now see you as ${res.name}`, 'success');
  return res;
}

// Re-applies the remembered name after a welcome. A resume already carries it,
// so this only fires when the server minted a new identity — and it can
// legitimately fail if another device took the name meanwhile.
async function restorePreferredName() {
  if (!preferredName || signaling.self?.name === preferredName) return;
  const res = await signaling.rename(preferredName);
  if (res.ok) {
    ui.renderSelf(signaling.self);
  } else if (!nameConflictReported) {
    nameConflictReported = true;
    ui.toast(`“${preferredName}” is taken on this network — you are ${signaling.self.name}.`, 'error');
  }
}

function teardownSession(reason, opts) {
  const s = session;
  session = null; // prevent the 'closed' handler from double-navigating
  sasConfirmed = false;
  preSasQueue = [];
  incomingItem = null;
  ui.closeFileOffer();
  s?.close(reason, opts);
}

let incomingItem = null;
let outgoingItem = null;

function refreshPeers() {
  ui.renderPeers([...peers.values()], (peer) => {
    if (session) teardownSession('Switched peers');
    openSession(peer, true).catch((err) => {
      console.error(err);
      ui.toast('Could not connect', 'error');
    });
  });
}

// ---- composer ---------------------------------------------------------------

function sendCurrentText() {
  const body = ui.els.textInput.value.trim();
  if (!body || !session || session.state !== 'open' || !sasConfirmed) return;
  const target = session;
  ui.els.textInput.value = '';
  autoGrow();
  target.sendText(body).then(() => {
    if (session === target) ui.addTextItem('out', body);
  }).catch(() => {
    if (!ui.els.textInput.value) {
      ui.els.textInput.value = body;
      autoGrow();
    }
    ui.toast('Send failed', 'error');
  });
}

// Files transfer strictly one at a time, but any number can be queued; each
// queued item shows its state and can be cancelled before or during its turn.
let activeEntry = null;

function sendFiles(files) {
  if (!session || session.state !== 'open' || !sasConfirmed) return;
  for (const file of files) {
    const forPeer = session;
    const entry = { skipped: false };
    const item = ui.addFileItem('out', { name: file.name, size: file.size }, () => {
      if (activeEntry === entry) {
        forPeer.cancelOutgoing();
      } else if (!entry.skipped) {
        entry.skipped = true;
        item.fail('Cancelled');
      }
    });
    item.setStatus('Queued');
    sendQueue = sendQueue.then(async () => {
      if (entry.skipped) return;
      if (session !== forPeer || forPeer.state !== 'open') {
        item.fail('Session closed');
        return;
      }
      activeEntry = entry;
      outgoingItem = item;
      item.setStatus('Sending…');
      try {
        await forPeer.sendFile(file);
        item.finish();
      } catch (err) {
        if (err.message === 'declined') item.fail('Declined by peer');
        else if (err.message === 'cancelled') item.fail('Cancelled');
        else item.fail('Transfer failed');
      } finally {
        activeEntry = null;
        outgoingItem = null;
      }
    });
  }
}

ui.els.selfChip.addEventListener('click', () => {
  ui.openNameDialog(signaling.self?.name ?? '', claimName);
});

ui.els.sendBtn.addEventListener('click', sendCurrentText);
ui.els.textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendCurrentText();
  }
});

function autoGrow() {
  const t = ui.els.textInput;
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 160) + 'px';
}
ui.els.textInput.addEventListener('input', autoGrow);

ui.els.fileInput.addEventListener('change', (e) => {
  sendFiles([...e.target.files]);
  e.target.value = '';
});

ui.els.sessionBack.addEventListener('click', () => {
  teardownSession('Session closed');
  ui.showPeersView();
});

// Drag & drop onto the session view.
const view = ui.els.sessionView;
view.addEventListener('dragover', (e) => {
  e.preventDefault();
  ui.els.dropOverlay.hidden = false;
});
view.addEventListener('dragleave', (e) => {
  if (e.target === view || e.relatedTarget === null) ui.els.dropOverlay.hidden = true;
});
view.addEventListener('drop', (e) => {
  e.preventDefault();
  ui.els.dropOverlay.hidden = true;
  if (e.dataTransfer?.files?.length) sendFiles([...e.dataTransfer.files]);
});

window.addEventListener('pagehide', () => teardownSession('Page closed'));

// PWA: installable app shell with an offline fallback (network-first, so
// users normally run exactly what the binary serves).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* optional */ });
}

signaling.connect();
