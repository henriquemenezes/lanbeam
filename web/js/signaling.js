// Signaling client: SSE stream for presence + relayed messages, plain POST
// for outbound signals. The relay never sees anything but opaque blobs.

export class Signaling extends EventTarget {
  #source = null;
  #token = null;
  self = null;

  connect() {
    // EventSource reconnects automatically; the server issues a fresh
    // identity on every (re)connection, which we surface as 'welcome'.
    this.#source = new EventSource('/events');

    this.#source.addEventListener('welcome', (e) => {
      const msg = JSON.parse(e.data);
      this.self = msg.you;
      this.#token = msg.token;
      this.#emit('welcome', { self: msg.you, peers: msg.peers });
    });
    this.#source.addEventListener('peer-joined', (e) => {
      this.#emit('peer-joined', JSON.parse(e.data));
    });
    this.#source.addEventListener('peer-left', (e) => {
      this.#emit('peer-left', JSON.parse(e.data));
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

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
