// A signer app, the way Amber behaves: it opens a nostrconnect:// link, answers over the relays named in it,
// keeps the key to itself, and signs what it's asked to. `log` is what it was asked.
import WebSocket from 'ws';
import { generateSecretKey, getPublicKey, finalizeEvent, nip44Encrypt, nip44Decrypt } from '../../src/core/crypto.js';

export class SignerApp {
  constructor(sk = generateSecretKey()) { this.sk = sk; this.pubkey = getPublicKey(sk); this.own = generateSecretKey(); this.log = []; this.asleep = false; }

  async open(uri) {
    const u = new URL(uri.replace('nostrconnect://', 'https://'));
    this.client = u.hostname;
    this.perms = u.searchParams.get('perms').split(',');
    this.ws = new WebSocket(u.searchParams.getAll('relay')[0]);
    await new Promise((ok, no) => { this.ws.on('open', ok); this.ws.on('error', no); });
    this.ws.on('message', (m) => this.hear(JSON.parse(String(m))));
    this.ws.send(JSON.stringify(['REQ', 's', { kinds: [24133], '#p': [getPublicKey(this.own)] }]));
    this.say({ id: 'hello', result: u.searchParams.get('secret') });
  }

  say(msg) {
    this.ws.send(JSON.stringify(['EVENT', finalizeEvent({
      kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', this.client]], content: nip44Encrypt(JSON.stringify(msg), this.own, this.client),
    }, this.own)]));
  }

  hear([type, , ev]) {
    if (type !== 'EVENT' || ev.pubkey !== this.client || this.asleep) return;
    const { id, method, params } = JSON.parse(nip44Decrypt(ev.content, this.own, this.client));
    this.log.push(method === 'sign_event' ? `sign_event:${JSON.parse(params[0]).kind}` : method);
    const answer = {
      get_public_key: () => this.pubkey,
      sign_event: () => JSON.stringify(finalizeEvent(JSON.parse(params[0]), this.sk)),
      nip44_encrypt: () => nip44Encrypt(params[1], this.sk, params[0]),
      nip44_decrypt: () => nip44Decrypt(params[1], this.sk, params[0]),
    }[method];
    try { this.say(answer ? { id, result: answer() } : { id, error: 'unsupported' }); } catch (err) { this.say({ id, error: err.message }); }
  }

  close() { this.ws?.close(); }
}
