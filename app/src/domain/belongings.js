// What belongs to one account: where it gets paid, whom it follows and hides, what it saved, and the item on its
// counter. One phone can hold several accounts, so all of this is kept by public key, and '' stands for nobody
// signed in yet. Everything here stays on the phone.

const LISTS = ['saved', 'follows', 'muted'];

export const emptyWallet = () => ({
  nwcUri: '',
  nwcInfo: null,
  lud16: '',
  btcWatchKey: '',
  btcNetwork: 'mainnet',
  btcNextIndex: 0,
  btcVerifiedFirstAddr: false,
  xmrSubaddresses: [],
  xmrUsed: [],
  xmrNetwork: 'mainnet',
  xmrHelperUrl: '',
});

const inUse = (w) => Boolean(w && (w.nwcUri || w.lud16 || w.btcWatchKey || w.xmrSubaddresses?.length));

export class Belongings {
  constructor(store) {
    this.store = store;
    this.wallets = {}; // public key -> wallet
    this.lists = {};   // public key -> { saved, follows, muted }, each a Set
    this.counter = {}; // public key -> the listing on its counter
  }

  wallet(who = '') { return (this.wallets[who] ||= emptyWallet()); }
  list(kind, who = '') { return (this.lists[who] ||= { saved: new Set(), follows: new Set(), muted: new Set() })[kind]; }
  walletEntries() { return Object.entries(this.wallets).filter(([, w]) => inUse(w)); }

  /**
   * `heirs`: who gets what was saved before accounts were kept apart. Whoever was selling with that wallet has to
   * keep it, or their next sale would fail.
   */
  async load(heirs = ['']) {
    const [wallets, lists, counter] = await Promise.all(['account_wallets_v1', 'account_lists_v1', 'account_counter_v1'].map((k) => this.store.get(k)));
    for (const [who, w] of Object.entries(wallets || {})) this.wallets[who] = { ...emptyWallet(), ...w };
    for (const [who, l] of Object.entries(lists || {})) for (const k of LISTS) (l[k] || []).forEach((x) => this.list(k, who).add(x));
    this.counter = counter || {};
    if (!wallets) {
      const old = await this.store.get('wallets_v2');
      if (inUse(old)) {
        for (const who of heirs) this.wallets[who] = { ...emptyWallet(), ...structuredClone(old) };
        await this.saveWallets();
      }
      if (old) await this.store.set('wallets_v2', null); // it can hold a wallet connection: one copy is enough
    }
    if (!lists) {
      let any = false;
      for (const [k, key] of [['saved', 'saved_coords_v2'], ['follows', 'follows_v2'], ['muted', 'muted_v2']]) {
        const old = await this.store.get(key);
        if (!Array.isArray(old) || !old.length) continue;
        any = true;
        for (const who of heirs) old.forEach((x) => this.list(k, who).add(x));
      }
      if (any) await this.saveLists();
    }
    if (!counter) {
      const old = await this.store.get('counter_item_v1');
      if (old) this.counter[String(old).split(':')[1] || ''] = old;
    }
  }

  saveWallets() { return this.store.set('account_wallets_v1', Object.fromEntries(this.walletEntries())); }
  saveLists() {
    return this.store.set('account_lists_v1', Object.fromEntries(Object.entries(this.lists).filter(([, l]) => LISTS.some((k) => l[k].size))
      .map(([who, l]) => [who, Object.fromEntries(LISTS.map((k) => [k, [...l[k]]]))])));
  }

  setCounter(coord) {
    const who = String(coord).split(':')[1];
    if (this.counter[who] === coord) return;
    this.counter[who] = coord;
    this.store.set('account_counter_v1', this.counter).catch(() => {});
  }

  /** The first account on the phone takes over what was set up before there was one. */
  async adopt(who) {
    if (inUse(this.wallets['']) && !inUse(this.wallets[who])) this.wallets[who] = this.wallets[''];
    for (const k of LISTS) for (const x of this.list(k)) this.list(k, who).add(x);
    delete this.wallets[''];
    delete this.lists[''];
    await Promise.all([this.saveWallets(), this.saveLists()]);
  }

  async forget(who) {
    for (const x of [this.wallets, this.lists, this.counter]) delete x[who];
    await Promise.all([this.saveWallets(), this.saveLists(), this.store.set('account_counter_v1', this.counter)]);
  }

  // Two accounts can share one wallet. An address handed out by one must never be handed out again by the other, or
  // a single payment would settle both orders.

  nextBtcIndex(w) { return Math.max(...[w, ...Object.values(this.wallets).filter((x) => x.btcWatchKey === w.btcWatchKey)].map((x) => x.btcNextIndex || 0)); }
  usedXmr() { return new Set(Object.values(this.wallets).flatMap((x) => x.xmrUsed || [])); }
}
