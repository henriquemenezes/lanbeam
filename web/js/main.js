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
let sendQueue = Promise.resolve(); // serializes outgoing file transfers

if (!window.isSecureContext || !crypto?.subtle) {
  ui.setStatus('error', 'Needs HTTPS');
  ui.toast('This page must be opened over HTTPS (or on localhost) for encryption to work.', 'error');
  throw new Error('insecure context');
}

// ---- signaling events -------------------------------------------------------

signaling.addEventListener('welcome', (e) => {
  const { self, peers: list } = e.detail;
  peers = new Map(list.map((p) => [p.id, p]));
  ui.setStatus('online', 'Ready');
  ui.renderSelf(self);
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
  ui.showSessionView(peer);

  session.addEventListener('open', (e) => {
    ui.markSessionOpen(e.detail.sas);
    ui.toast(`Secure channel with ${peer.name} — verify code ${e.detail.sas}`);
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
    const accept = await ui.askFileOffer(peer.name, e.detail.meta);
    if (!session) return;
    session.respondToOffer(accept);
    if (accept) incomingItem = ui.addFileItem('in', e.detail.meta);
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

function teardownSession(reason) {
  const s = session;
  session = null; // prevent the 'closed' handler from double-navigating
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
  if (!body || !session || session.state !== 'open') return;
  session.sendText(body).then(() => {
    ui.addTextItem('out', body);
    ui.els.textInput.value = '';
    autoGrow();
  }).catch(() => ui.toast('Send failed', 'error'));
}

function sendFiles(files) {
  if (!session || session.state !== 'open') return;
  for (const file of files) {
    const forPeer = session;
    sendQueue = sendQueue.then(async () => {
      if (session !== forPeer || forPeer.state !== 'open') return;
      outgoingItem = ui.addFileItem('out', { name: file.name, size: file.size });
      try {
        await forPeer.sendFile(file);
        outgoingItem.finish();
      } catch (err) {
        outgoingItem.fail(err.message === 'declined' ? 'Declined by peer' : 'Transfer failed');
      } finally {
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

signaling.connect();
