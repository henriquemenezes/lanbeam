// Orchestration: wires signaling, sessions, and UI together.
//
// Session policy (strictly 1-to-1): at most one active session. Clicking a
// peer initiates; an incoming offer is auto-answered when idle, or wins/loses
// a deterministic tie-break when both sides dialed each other simultaneously.

import { Signaling } from './signaling.js';
import { Session } from './session.js';
import * as ui from './ui.js';

const signaling = new Signaling();

let peers = new Map(); // id -> PeerInfo
let session = null;    // active Session or null
let sasConfirmed = false; // user attested the SAS matches; gates all sending
let sendQueue = Promise.resolve(); // serializes outgoing file transfers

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

signaling.addEventListener('peer-left', (e) => {
  const peer = peers.get(e.detail.id);
  peers.delete(e.detail.id);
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
  const { from, data } = e.detail;
  if (session && session.peer.id === from) {
    session.handleSignal(data);
    return;
  }
  if (data.kind !== 'offer') return; // stray ice/bye for a dead session

  const peer = peers.get(from);
  if (!peer) return;

  if (session && session.state === 'connecting' && signaling.self.id < from) {
    // Glare: both sides dialed at once. The lower id keeps its own offer and
    // ignores the incoming one; the higher id (their side) answers ours.
    return;
  }
  if (session) {
    if (session.state === 'open') {
      // Busy with someone else: politely refuse by ignoring; the caller
      // times out via 'peer unreachable' when we send bye.
      await signaling.send(from, { kind: 'bye' });
      return;
    }
    teardownSession('Superseded by incoming call');
  }
  await openSession(peer, false, data);
});

// ---- session lifecycle ------------------------------------------------------

async function openSession(peer, initiator, firstSignal = null) {
  session = new Session(signaling, peer, initiator);
  sasConfirmed = false;
  ui.showSessionView(peer);

  session.addEventListener('open', (e) => {
    const { sas, fingerprint } = e.detail;
    const trusted = fingerprint !== null && isTrustedDevice(fingerprint);
    if (trusted) sasConfirmed = true;
    ui.markSessionOpen(sas, {
      trusted,
      onConfirm: () => {
        sasConfirmed = true;
        if (fingerprint) rememberTrustedDevice(fingerprint);
      },
      onMismatch: () => {
        teardownSession('Security codes did not match');
        ui.showPeersView();
        ui.toast('Codes differ: the connection is not trustworthy and was closed.', 'error');
      },
    });
    ui.toast(trusted
      ? `Secure channel with ${peer.name} — device verified earlier`
      : `Secure channel with ${peer.name} — confirm the code to start sharing`);
  });

  session.addEventListener('closed', (e) => {
    if (session?.peer.id === peer.id) {
      session = null;
      ui.showPeersView();
      ui.toast(e.detail.reason, 'info');
    }
  });

  session.addEventListener('text', (e) => {
    ui.addTextItem('in', e.detail.body);
  });

  session.addEventListener('file-offer', async (e) => {
    const meta = e.detail.meta;
    // Small files assemble in RAM and auto-download; big ones stream straight
    // to disk (File System Access API) so size is bounded by disk, not RAM.
    const STREAM_THRESHOLD = 256 * 1024 * 1024;
    const wantStream = 'showSaveFilePicker' in window && meta.size > STREAM_THRESHOLD;
    // Without streaming, the whole file is assembled in RAM; warn from 1 GiB.
    const warning = !wantStream && meta.size > 1 << 30
      ? `This browser keeps the whole file in memory while receiving — ${ui.formatBytes(meta.size)} may crash the tab.`
      : '';
    const accept = await ui.askFileOffer(peer.name, meta, warning);
    if (!session) return;

    let writer = null;
    if (accept && wantStream) {
      // Still inside the accept-click user gesture, so the picker may open.
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: meta.name });
        writer = await handle.createWritable();
      } catch (err) {
        if (err?.name === 'AbortError') { // user closed the picker: decline
          session?.respondToOffer(false);
          return;
        }
        writer = null; // picker unavailable; fall back to in-RAM Blob
      }
      if (!session) { writer?.abort().catch(() => {}); return; }
    }
    session.respondToOffer(accept, writer);
    if (accept) {
      incomingItem = ui.addFileItem('in', meta, () => session?.cancelIncoming());
    }
  });

  session.addEventListener('transfer', (e) => {
    const { dir, phase, received, sent } = e.detail;
    if (dir === 'in' && incomingItem) {
      if (phase === 'receiving') incomingItem.progress(received ?? 0);
      if (phase === 'cancelled') { incomingItem.fail('Cancelled'); incomingItem = null; }
    } else if (dir === 'out' && outgoingItem && phase === 'sending') {
      outgoingItem.progress(sent ?? 0);
    }
  });

  session.addEventListener('file', (e) => {
    if (incomingItem) {
      incomingItem.finish(e.detail.blob);
      incomingItem = null;
    }
    ui.toast(`Received ${e.detail.meta.name}`, 'success');
  });

  await session.start();
  if (firstSignal) await session.handleSignal(firstSignal);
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

function teardownSession(reason) {
  const s = session;
  session = null; // prevent the 'closed' handler from double-navigating
  sasConfirmed = false;
  s?.close(reason);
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
  session.sendText(body).then(() => {
    ui.addTextItem('out', body);
    ui.els.textInput.value = '';
    autoGrow();
  }).catch(() => ui.toast('Send failed', 'error'));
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
