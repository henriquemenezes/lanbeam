// DOM rendering helpers. No framework: small, explicit functions that own
// well-defined regions of the page. All dynamic values go through
// textContent; structural markup comes from <template> elements.

import { drawQR } from './qr.js';

export const els = {
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  peersView: document.getElementById('peers-view'),
  peerGrid: document.getElementById('peer-grid'),
  emptyState: document.getElementById('empty-state'),
  urlHint: document.getElementById('url-hint'),
  qrWrap: document.getElementById('qr-wrap'),
  qrCanvas: document.getElementById('qr-canvas'),
  selfChip: document.getElementById('self-chip'),
  selfName: document.getElementById('self-name'),
  selfIcon: document.getElementById('self-icon'),
  sessionView: document.getElementById('session-view'),
  sessionBack: document.getElementById('session-back'),
  sessionPeerIcon: document.getElementById('session-peer-icon'),
  sessionPeerName: document.getElementById('session-peer-name'),
  sessionPeerSub: document.getElementById('session-peer-sub'),
  sas: document.getElementById('sas'),
  sasCode: document.getElementById('sas-code'),
  sasVerify: document.getElementById('sas-verify'),
  sasConfirm: document.getElementById('sas-confirm'),
  sasMismatch: document.getElementById('sas-mismatch'),
  feed: document.getElementById('feed'),
  textInput: document.getElementById('text-input'),
  sendBtn: document.getElementById('send-btn'),
  fileInput: document.getElementById('file-input'),
  offerDialog: document.getElementById('offer-dialog'),
  offerPeer: document.getElementById('offer-peer'),
  offerName: document.getElementById('offer-name'),
  offerSize: document.getElementById('offer-size'),
  offerWarning: document.getElementById('offer-warning'),
  offerAccept: document.getElementById('offer-accept'),
  offerDecline: document.getElementById('offer-decline'),
  dropOverlay: document.getElementById('drop-overlay'),
  toasts: document.getElementById('toasts'),
};

function clone(templateId) {
  return document.getElementById(templateId).content.cloneNode(true);
}

function deviceIcon(device) {
  const id = ['desktop', 'phone', 'tablet'].includes(device) ? device : 'desktop';
  return clone(`tpl-icon-${id}`);
}

export function setStatus(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
}

export function renderSelf(self) {
  els.selfChip.hidden = false;
  els.selfName.textContent = self.name;
  els.selfIcon.replaceChildren(deviceIcon(self.device));
}

export function renderPeers(peers, onSelect) {
  els.peerGrid.replaceChildren();
  for (const peer of peers) {
    const frag = clone('tpl-peer');
    const btn = frag.querySelector('.peer');
    btn.querySelector('.peer-avatar').appendChild(deviceIcon(peer.device));
    btn.querySelector('.peer-name').textContent = peer.name;
    btn.querySelector('.peer-label').textContent = peer.label;
    btn.addEventListener('click', () => onSelect(peer));
    els.peerGrid.appendChild(frag);
  }
  els.emptyState.hidden = peers.length > 0;
  if (peers.length === 0) {
    els.urlHint.textContent = location.origin;
    renderOnboardingQR();
  }
}

// Draws a QR of the URL other devices should open — the LAN address from the
// server when this page was opened via localhost, our own origin otherwise.
// Generated entirely locally (web/js/qr.js); the URL never leaves the LAN.
let qrURL = null;
async function renderOnboardingQR() {
  if (qrURL === null) {
    qrURL = location.origin;
    if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      try {
        const { urls } = await (await fetch('/addrs')).json();
        if (urls?.length) qrURL = urls[0];
      } catch { /* offline relay endpoint; keep origin */ }
    }
  }
  els.qrWrap.hidden = !drawQR(els.qrCanvas, qrURL);
}

export function showSessionView(peer) {
  els.peersView.hidden = true;
  els.sessionView.hidden = false;
  els.sessionPeerIcon.replaceChildren(deviceIcon(peer.device));
  els.sessionPeerName.textContent = peer.name;
  els.sessionPeerSub.textContent = 'Establishing secure channel…';
  els.sas.hidden = true;
  els.sasVerify.hidden = true;
  setComposerEnabled(false);
  els.feed.replaceChildren();
}

export function showPeersView() {
  els.sessionView.hidden = true;
  els.peersView.hidden = false;
}

// The composer stays locked until the user confirms the SAS matches on both
// devices — an unverified channel must not carry content.
export function setComposerEnabled(on) {
  els.sendBtn.disabled = !on;
  els.textInput.disabled = !on;
  els.fileInput.disabled = !on;
}

// Shows the SAS and gates the composer behind explicit user confirmation.
// onConfirm fires when the user attests the codes match; onMismatch when
// they report a difference (the caller should end the session). `trusted`
// skips the gate for devices already verified once (TOFU).
export function markSessionOpen(sas, { trusted = false, onConfirm, onMismatch }) {
  els.sasCode.textContent = sas.slice(0, 3) + ' ' + sas.slice(3);
  els.sas.hidden = false;
  if (trusted) {
    els.sessionPeerSub.textContent = 'End-to-end encrypted · trusted device';
    els.sasVerify.hidden = true;
    setComposerEnabled(true);
    els.textInput.focus();
    return;
  }
  els.sessionPeerSub.textContent = 'Verify the security code on both devices';
  els.sasVerify.hidden = false;
  setComposerEnabled(false);
  els.sasConfirm.onclick = () => {
    els.sasConfirm.onclick = els.sasMismatch.onclick = null;
    els.sasVerify.hidden = true;
    els.sessionPeerSub.textContent = 'End-to-end encrypted · code verified';
    setComposerEnabled(true);
    els.textInput.focus();
    onConfirm?.();
  };
  els.sasMismatch.onclick = () => {
    els.sasConfirm.onclick = els.sasMismatch.onclick = null;
    onMismatch?.();
  };
  els.sasConfirm.focus();
}

// ---- feed items ------------------------------------------------------------

function addFeedItem(cls, node) {
  const item = document.createElement('div');
  item.className = `feed-item ${cls}`;
  item.appendChild(node);
  els.feed.appendChild(item);
  els.feed.scrollTop = els.feed.scrollHeight;
  return item;
}

export function addTextItem(dir, body) {
  const wrap = document.createElement('div');
  wrap.className = 'bubble';
  const text = document.createElement('div');
  text.className = 'bubble-text';
  text.textContent = body;
  const copy = document.createElement('button');
  copy.className = 'copy-btn';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(body);
      copy.textContent = 'Copied ✓';
    } catch {
      copy.textContent = 'Copy failed';
    }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  });
  wrap.append(text, copy);
  addFeedItem(dir, wrap);
}

// Returns an updater for transfer progress; call progress(bytes) as data
// moves, then finish(blob) (incoming; null when already streamed to disk),
// finish() (outgoing) or fail(text). onCancel, when given, wires the Cancel
// button shown while the transfer is running.
export function addFileItem(dir, meta, onCancel = null) {
  const frag = clone('tpl-file-bubble');
  const wrap = frag.querySelector('.file-bubble');
  wrap.querySelector('.file-name').textContent = meta.name;
  wrap.querySelector('.file-size').textContent = formatBytes(meta.size);
  const fill = wrap.querySelector('.progress-fill');
  const status = wrap.querySelector('.file-status');
  const cancel = wrap.querySelector('.file-cancel');
  status.textContent = dir === 'out' ? 'Sending…' : 'Receiving…';
  if (onCancel) {
    cancel.addEventListener('click', () => onCancel());
  } else {
    cancel.remove();
  }
  addFeedItem(dir, wrap);
  const settle = () => wrap.querySelector('.file-cancel')?.remove();

  return {
    setStatus(text) {
      status.textContent = text;
    },
    progress(bytes) {
      const pct = meta.size ? Math.min(100, (bytes / meta.size) * 100) : 100;
      fill.style.width = pct.toFixed(1) + '%';
    },
    finish(blob) {
      settle();
      fill.style.width = '100%';
      wrap.querySelector('.progress').remove();
      if (!blob) {
        status.textContent = dir === 'out' ? 'Sent ✓' : 'Saved ✓';
        return;
      }
      status.remove();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.className = 'btn primary save-btn';
      link.href = url;
      link.download = meta.name;
      link.textContent = 'Save file';
      wrap.appendChild(link);
      // Try to trigger the download immediately; iOS Safari may require the
      // explicit tap on the link instead, which stays available.
      link.click();
    },
    fail(text) {
      settle();
      wrap.querySelector('.progress')?.remove();
      status.textContent = text;
      wrap.classList.add('failed');
    },
  };
}

// ---- dialog & toasts -------------------------------------------------------

export function askFileOffer(peerName, meta, warning = '') {
  return new Promise((resolve) => {
    els.offerPeer.textContent = peerName;
    els.offerName.textContent = meta.name;
    els.offerSize.textContent = formatBytes(meta.size);
    els.offerWarning.textContent = warning;
    els.offerWarning.hidden = !warning;
    const done = (accepted) => {
      els.offerAccept.onclick = els.offerDecline.onclick = null;
      els.offerDialog.close();
      resolve(accepted);
    };
    els.offerAccept.onclick = () => done(true);
    els.offerDecline.onclick = () => done(false);
    els.offerDialog.oncancel = () => done(false);
    els.offerDialog.showModal();
  });
}

export function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  els.toasts.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 300);
  }, 3500);
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}
