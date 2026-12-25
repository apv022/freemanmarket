// Offline shell. Each build is one sealed set of files: the phone keeps using the set it has until the new
// one is completely downloaded, so a half-finished update on bad Wi-Fi can't break the counter.
// It never touches relays, wallets or image servers.
// Inside Sol the Anchor sets HOSTED. There Sol may first want a sign-in, so a page load asks the Anchor and only falls
// back to the saved copy when it is away, and what the Anchor itself answers is never saved.
const HOSTED = false;
const CACHE = 'freeman-shell-__BUILD_HASH__';
const FILES = ['__SHELL_FILES__'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('freeman-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.cache === 'no-store' || url.pathname.endsWith('BUILD_HASH.json')) return; // always the live copy
  if (HOSTED && /^\/(_sol|sol|kit)\//.test(url.pathname)) return;
  if (HOSTED && req.mode === 'navigate') {
    if (url.pathname !== '/') return;
    const saved = () => caches.open(CACHE).then((c) => c.match('./', { ignoreSearch: true }));
    const live = fetch(req);
    const slow = new Promise((ok) => setTimeout(ok, 4000)).then(saved);
    event.respondWith(Promise.race([live, slow.then((hit) => hit || live)]).then((r) => (r.status >= 500 ? saved().then((hit) => hit || r) : r)).catch(() => saved().then((hit) => hit || Response.error())));
    return;
  }
  const key = req.mode === 'navigate' ? './' : req;
  event.respondWith(caches.open(CACHE).then((c) => c.match(key, { ignoreSearch: true })).then((hit) => hit || fetch(req)));
});
