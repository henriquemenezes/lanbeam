// Signaling client: SSE stream for presence + relayed messages, plain POST
// for outbound signals. The relay never sees anything but opaque blobs.

// The resume key lets a reconnecting EventSource pick its identity back up
// within the server's grace window instead of appearing as a new peer.
// sessionStorage additionally survives a page reload inside that window.
function resumeKey() {
  try {
    let key = sessionStorage.getItem('lanbeam-resume');
    if (!key) {
      key = randomHex(16);
      sessionStorage.setItem('lanbeam-resume', key);
    }
    return key;
  } catch {
    return randomHex(16); // storage blocked: still stable per page lifetime
  }
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export class Signaling extends EventTarget {
  #source = null;
  #token = null;
  #resume = resumeKey();
  self = null;

  connect() {
    // EventSource reconnects automatically; the server resumes our identity
    // when we come back within its grace window, otherwise it issues a fresh
    // one. Either way the outcome is surfaced as 'welcome'.
    this.#source = new EventSource('/events?resume=' + encodeURIComponent(this.#resume));

    this.#source.addEventListener('welcome', (e) => {
      const msg = JSON.parse(e.data);
      const resumed = this.self !== null && this.self.id === msg.you.id;
      this.self = msg.you;
      this.#token = msg.token;
      this.#emit('welcome', { self: msg.you, peers: msg.peers, resumed });
    });
    this.#source.addEventListener('peer-joined', (e) => {
      this.#emit('peer-joined', JSON.parse(e.data));
    });
    this.#source.addEventListener('peer-left', (e) => {
      this.#emit('peer-left', JSON.parse(e.data));
    });
    this.#source.addEventListener('peer-renamed', (e) => {
      this.#emit('peer-renamed', JSON.parse(e.data));
    });
    this.#source.addEventListener('signal', (e) => {
      this.#emit('signal', JSON.parse(e.data));
    });
    this.#source.onopen = () => this.#emit('open', null);
    this.#source.onerror = () => this.#emit('down', null);
  }

  // Sends an opaque payload to a peer. Resolves false if the peer is gone.
  async send(toId, data) {
    const res = await fetch('/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: this.#token, to: toId, data }),
    });
    return res.ok;
  }

  // Claims a display name. The server owns uniqueness across the network, so
  // this can fail for reasons no local check can predict; the rejection
  // message it returns is written for the person who typed the name.
  // Resolves { ok: true, name } (the server-normalized form) or
  // { ok: false, error }.
  async rename(name) {
    let res;
    try {
      res = await fetch('/name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: this.#token, name }),
      });
    } catch {
      return { ok: false, error: 'Could not reach the relay — check the connection.' };
    }
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: payload.error ?? 'Could not change the name.' };
    }
    this.self = { ...this.self, name: payload.name };
    return { ok: true, name: payload.name };
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
