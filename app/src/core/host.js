// Where this copy of the app runs. On a website the page reaches relays, wallets and image servers by itself. Inside
// Sol it may only talk to the Anchor it came from, so solnet.js, loaded only there, routes everything through that.
export const SOL_RELAY = 'sol://market';
export const PUBLIC_COPY = 'https://freeman.solarae.io/';

export const onSol = typeof document !== 'undefined' && document.documentElement.dataset.host === 'sol';

export const host = {
  sol: onSol,
  me: '',                 // the Sol person this Anchor belongs to
  name: '',
  media: (url) => url,    // the address to show a picture or video from
  outgoing: (method, url, headers) => ({ method, url, headers }), // for an upload that counts as it goes
  status: (xhr) => xhr.status,
  own: () => {},          // relay and helper addresses the owner typed in, which may be on their own network
  wake: () => {},
  away: false,            // inside Sol: the Anchor doesn't answer
  ask: null,              // talks to this Anchor's own part: ask(path, { method, body })
};

/** No connection? A page from an Anchor on this very computer has all it needs without the internet. */
export const isOffline = () => (host.sol ? host.away : typeof navigator !== 'undefined' && navigator.onLine === false);

/** A picture kept on Sol: "sol:<person>/sha256:<hash>". It means nothing anywhere else. */
export const isSolMedia = (url) => /^sol:[a-zA-Z0-9]{1,128}\/sha256:[0-9a-f]{64}$/.test(String(url || ''));
export const mediaSrc = (url) => host.media(url);

/** The page's own address without what comes after it, for links other people will open. */
export function linkBase(settings) {
  if (host.sol) return settings?.linkBase || PUBLIC_COPY;
  return typeof location === 'undefined' ? PUBLIC_COPY : location.href.split('#')[0].split('?')[0];
}
