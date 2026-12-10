// DOM rendering helpers. No framework: small, explicit functions that own
// well-defined regions of the page. All dynamic values go through
// textContent; structural markup comes from <template> elements.

import { drawQR } from './qr.js';

export const els = {
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  themeToggle: document.getElementById('theme-toggle'),
  themeIcon: document.getElementById('theme-icon'),
  peersView: document.getElementById('peers-view'),
  peersHeader: document.getElementById('peers-header'),
  peersCount: document.getElementById('peers-count'),
  peerGrid: document.getElementById('peer-grid'),
  radar: document.getElementById('radar'),
  radarBurst: document.getElementById('radar-burst'),
  emptyState: document.getElementById('empty-state'),
  urlHint: document.getElementById('url-hint'),
  urlCopy: document.getElementById('url-copy'),
  urlCopyText: document.getElementById('url-copy-text'),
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
  sasVerifyCode: document.getElementById('sas-verify-code'),
  sasConfirm: document.getElementById('sas-confirm'),
  sasMismatch: document.getElementById('sas-mismatch'),
  feed: document.getElementById('feed'),
  textInput: document.getElementById('text-input'),
  sendBtn: document.getElementById('send-btn'),
  fileInput: document.getElementById('file-input'),
  connectDialog: document.getElementById('connect-dialog'),
  connectIcon: document.getElementById('connect-icon'),
  connectName: document.getElementById('connect-name'),
  connectLabel: document.getElementById('connect-label'),
  connectTrust: document.getElementById('connect-trust'),
  connectCountdown: document.getElementById('connect-countdown'),
  connectBar: document.getElementById('connect-bar'),
  connectAccept: document.getElementById('connect-accept'),
  connectDecline: document.getElementById('connect-decline'),
  nameDialog: document.getElementById('name-dialog'),
  nameForm: document.getElementById('name-form'),
  nameInput: document.getElementById('name-input'),
  nameError: document.getElementById('name-error'),
  nameSave: document.getElementById('name-save'),
  nameCancel: document.getElementById('name-cancel'),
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

// ---- theme switcher (auto / dark / light) -----------------------------------

const THEME_KEY = 'lanbeam-theme';
const THEME_MODES = ['auto', 'dark', 'light'];

function readTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return THEME_MODES.includes(saved) ? saved : 'auto';
  } catch {
    return 'auto';
  }
}

function applyTheme(mode) {
  if (mode === 'auto') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = mode;
  }
  const icons = { auto: 'tpl-icon-auto', dark: 'tpl-icon-moon', light: 'tpl-icon-sun' };
  const labels = { auto: 'System theme', dark: 'Dark theme', light: 'Light theme' };
  els.themeIcon.replaceChildren(clone(icons[mode]));
  els.themeToggle.title = `${labels[mode]} — click to switch`;
  els.themeToggle.setAttribute('aria-label', `${labels[mode]}, switch color theme`);
}

let currentTheme = readTheme();
applyTheme(currentTheme);

els.themeToggle.addEventListener('click', () => {
  currentTheme = THEME_MODES[(THEME_MODES.indexOf(currentTheme) + 1) % THEME_MODES.length];
  applyTheme(currentTheme);
  try {
    if (currentTheme === 'auto') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, currentTheme);
  } catch { /* storage blocked: preference applies to this tab */ }
});

// Onboarding URL copy action.
els.urlCopy.addEventListener('click', async () => {
  const url = els.urlHint.textContent;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    els.urlCopyText.textContent = 'Copied';
  } catch {
    els.urlCopyText.textContent = 'Failed';
  }
  setTimeout(() => { els.urlCopyText.textContent = 'Copy'; }, 1500);
});

export function setStatus(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
}

export function renderSelf(self) {
  els.selfChip.hidden = false;
  els.selfName.textContent = self.name;
  els.selfIcon.replaceChildren(deviceIcon(self.device));
}

// The background radar mirrors how much company we have: idle and active wave
// layers cross-fade smoothly (no phase jump) with a one-shot flare each time
// the crowd grows.
let radarPeerCount = 0;
function tuneRadar(count) {
  els.radar.dataset.signal = count > 0 ? 'strong' : 'idle';
  if (count > radarPeerCount) {
    els.radarBurst.classList.remove('is-bursting');
    void els.radarBurst.offsetWidth;
    els.radarBurst.classList.add('is-bursting');
  }
  radarPeerCount = count;
}

export function renderPeers(peers, onSelect) {
  tuneRadar(peers.length);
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
  els.peersHeader.hidden = peers.length === 0;
  if (peers.length > 0) {
    els.peersCount.textContent = `${peers.length} ${peers.length === 1 ? 'device' : 'devices'} nearby`;
  }
  els.emptyState.hidden = peers.length > 0;
  if (peers.length === 0) {
    els.urlHint.textContent = qrURL ?? location.origin;
    renderOnboardingQR();
  }
}

// Draws a QR of the URL other devices should open — the LAN address from the
// server when this page was opened via localhost, our own origin otherwise.
// Generated entirely locally (web/js/qr.js); the URL never leaves the LAN.
let qrURL = null;
async function renderOnboardingQR() {
  let target = qrURL;
  if (target === null) {
    target = location.origin;
    if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      try {
        const res = await fetch('/addrs');
        if (res.ok) {
          const { urls } = await res.json();
          if (urls?.length) {
            target = urls[0];
            qrURL = target;
          }
        }
      } catch { /* transient failure: fall back to origin without locking the cache */ }
    } else {
      qrURL = target;
    }
  }
  els.urlHint.textContent = target;
  els.qrWrap.hidden = !drawQR(els.qrCanvas, target);
}

let sessionObjectURLs = [];

function revokeSessionObjectURLs() {
  for (const url of sessionObjectURLs) URL.revokeObjectURL(url);
  sessionObjectURLs = [];
}

// initiator distinguishes the two waits: we are waiting for them to accept,
// or they already did and the channel is coming up.
export function showSessionView(peer, { initiator = false } = {}) {
  revokeSessionObjectURLs();
  closeFileOffer();
  els.sasConfirm.onclick = els.sasMismatch.onclick = null;
  els.peersView.hidden = true;
  els.sessionView.hidden = false;
  els.sessionPeerIcon.replaceChildren(deviceIcon(peer.device));
  els.sessionPeerName.textContent = peer.name;
  els.sessionPeerSub.textContent = initiator
    ? `Waiting for ${peer.name} to accept…`
    : 'Establishing secure channel…';
  els.sas.hidden = true;
  els.sas.dataset.verified = 'false';
  els.sasVerify.hidden = true;
  setComposerEnabled(false);
  // Waiting on the other person to accept can take the full request timeout,
  // so the panel says what it is waiting for instead of sitting empty.
  els.feed.replaceChildren(waitingNode(initiator
    ? `Waiting for ${peer.name} to accept the connection…`
    : 'Setting up the encrypted channel…'));
}

function waitingNode(text) {
  const wrap = document.createElement('div');
  wrap.className = 'feed-waiting';
  const dots = document.createElement('div');
  dots.className = 'waiting-dots';
  dots.append(...[0, 1, 2].map(() => document.createElement('span')));
  const label = document.createElement('p');
  label.textContent = text;
  wrap.append(dots, label);
  return wrap;
}

export function showPeersView() {
  revokeSessionObjectURLs();
  closeFileOffer();
  els.sasConfirm.onclick = els.sasMismatch.onclick = null;
  const wasInSession = !els.sessionView.hidden;
  els.sessionView.hidden = true;
  els.peersView.hidden = false;
  if (wasInSession) {
    const target = els.peerGrid.querySelector('.peer') ?? (!els.selfChip.hidden ? els.selfChip : null);
    target?.focus();
  }
}

// Keeps the session header in sync when the connected peer renames itself
// mid-session.
export function setSessionPeerName(name) {
  els.sessionPeerName.textContent = name;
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
  els.feed.querySelector('.feed-waiting')?.remove();
  els.sasCode.textContent = sas.slice(0, 3) + ' ' + sas.slice(3);
  els.sasVerifyCode.textContent = sas.slice(0, 3) + ' · ' + sas.slice(3);
  els.sas.hidden = false;
  if (trusted) {
    els.sas.dataset.verified = 'true';
    els.sessionPeerSub.textContent = 'End-to-end encrypted · trusted device';
    els.sasVerify.hidden = true;
    setComposerEnabled(true);
    els.textInput.focus();
    return;
  }
  els.sas.dataset.verified = 'false';
  els.sessionPeerSub.textContent = 'Verify the security code on both devices';
  els.sasVerify.hidden = false;
  setComposerEnabled(false);
  els.sasConfirm.onclick = () => {
    els.sasConfirm.onclick = els.sasMismatch.onclick = null;
    els.sas.dataset.verified = 'true';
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
  copy.type = 'button';
  copy.className = 'copy-btn';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(body);
      copy.textContent = 'Copied';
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
  const verb = dir === 'out' ? 'Sending' : 'Receiving';
  status.textContent = `${verb}…`;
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
      status.textContent = `${verb}… ${Math.round(pct)}% · ${formatBytes(bytes)} / ${formatBytes(meta.size)}`;
    },
    finish(blob) {
      settle();
      fill.style.width = '100%';
      wrap.querySelector('.progress')?.remove();
      wrap.classList.add('done');
      if (!blob) {
        status.textContent = dir === 'out' ? 'Sent' : 'Saved to disk';
        return;
      }
      status.remove();
      const url = URL.createObjectURL(blob);
      sessionObjectURLs.push(url);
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

// How long an unanswered connection request stays on screen. Long enough to
// walk over to the other device, short enough that a forgotten dialog stops
// blocking the next request.
const CONNECT_TIMEOUT_MS = 30_000;

let dismissConnectRequest = null;

// Asks whether to let `peer` connect. Resolves 'accept', 'decline' (the user
// said no, or dismissed the dialog), 'timeout' (nobody answered) or whatever
// outcome closeConnectRequest was given. `trusted` reflects a device whose
// security code was verified in an earlier session.
export function askConnectRequest(peer, { trusted = false, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    els.connectIcon.replaceChildren(deviceIcon(peer.device));
    els.connectName.textContent = peer.name;
    els.connectLabel.textContent = peer.label;
    els.connectTrust.textContent = trusted
      ? 'You verified this device in an earlier session.'
      : 'First time connecting — you will verify a 6-digit code.';
    els.connectTrust.classList.toggle('trusted', trusted);

    let timer = 0;
    const done = (outcome) => {
      clearInterval(timer);
      dismissConnectRequest = null;
      els.connectAccept.onclick = els.connectDecline.onclick = null;
      els.connectDialog.oncancel = null;
      if (els.connectDialog.open) els.connectDialog.close();
      resolve(outcome);
    };
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const remMs = Math.max(0, deadline - Date.now());
      const left = Math.ceil(remMs / 1000);
      els.connectCountdown.textContent = `Declines automatically in ${left}s`;
      els.connectBar.style.transform = `scaleX(${(remMs / timeoutMs).toFixed(4)})`;
      if (remMs <= 0) done('timeout');
    };

    dismissConnectRequest = done;
    els.connectAccept.onclick = () => done('accept');
    els.connectDecline.onclick = () => done('decline');
    els.connectDialog.oncancel = () => done('decline');
    tick();
    timer = setInterval(tick, 400);
    els.connectDialog.showModal();
    // Decline holds focus: a stray Enter must never accept a connection.
    els.connectDecline.focus();
  });
}

// Closes a pending request from the outside (the caller hung up or vanished).
export function closeConnectRequest(outcome = 'decline') {
  dismissConnectRequest?.(outcome);
}

// Opens the rename dialog seeded with `current`. submit(name) performs the
// actual claim and resolves { ok } or { ok: false, error }; a rejected name
// keeps the dialog open with the message under the field, since only the
// server can tell whether a name is still free.
export function openNameDialog(current, submit) {
  els.nameInput.value = current;
  els.nameError.hidden = true;
  els.nameError.textContent = '';
  setNameBusy(false);

  const close = () => {
    els.nameForm.onsubmit = els.nameCancel.onclick = els.nameDialog.oncancel = null;
    if (els.nameDialog.open) els.nameDialog.close();
  };
  els.nameCancel.onclick = close;
  els.nameDialog.oncancel = close;
  els.nameForm.onsubmit = async (e) => {
    e.preventDefault();
    setNameBusy(true);
    const { ok, error } = await submit(els.nameInput.value);
    if (ok) {
      close();
      return;
    }
    setNameBusy(false);
    els.nameError.textContent = error;
    els.nameError.hidden = false;
    els.nameInput.focus();
    els.nameInput.select();
  };

  els.nameDialog.showModal();
  els.nameInput.focus();
  els.nameInput.select();
}

function setNameBusy(busy) {
  els.nameInput.disabled = busy;
  els.nameSave.disabled = busy;
  els.nameCancel.disabled = busy;
  els.nameSave.textContent = busy ? 'Saving…' : 'Save';
}

let dismissFileOffer = null;

export function askFileOffer(peerName, meta, warning = '') {
  closeFileOffer();
  return new Promise((resolve) => {
    els.offerPeer.textContent = peerName;
    els.offerName.textContent = meta.name;
    els.offerSize.textContent = formatBytes(meta.size);
    els.offerWarning.textContent = warning;
    els.offerWarning.hidden = !warning;
    const done = (accepted) => {
      dismissFileOffer = null;
      els.offerAccept.onclick = els.offerDecline.onclick = null;
      els.offerDialog.oncancel = null;
      if (els.offerDialog.open) els.offerDialog.close();
      resolve(accepted);
    };
    dismissFileOffer = done;
    els.offerAccept.onclick = () => done(true);
    els.offerDecline.onclick = () => done(false);
    els.offerDialog.oncancel = () => done(false);
    els.offerDialog.showModal();
    // Decline holds focus: a stray Enter must never accept an unexpected file.
    els.offerDecline.focus();
  });
}

// Closes an open file-offer prompt when the sender cancels or the session ends.
export function closeFileOffer() {
  dismissFileOffer?.(false);
}

export function toast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  els.toasts.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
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
