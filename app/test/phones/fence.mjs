// Tests stay on this machine. The app itself talks to public relays, image servers and price feeds, and a
// test must never reach any of them. Prices are answered here so the dollar estimate can be seen.
export async function onlyThisMachine(ctx) {
  await ctx.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname) && /^https?:$/.test(url.protocol), (route) => {
    const { hostname, href } = new URL(route.request().url());
    const json = (body) => route.fulfill({ json: body, headers: { 'Access-Control-Allow-Origin': '*' } });
    if (hostname === 'api.coinbase.com' && href.includes('BTC-CAD')) return json({ data: { base: 'BTC', currency: 'CAD', amount: '120000.00' } });
    if (hostname === 'api.kraken.com' && href.includes('XBTCAD')) return json({ error: [], result: { XXBTZCAD: { c: ['120100.0', '0.1'] } } });
    return route.abort();
  });
  await ctx.routeWebSocket?.((url) => !['127.0.0.1', 'localhost'].includes(url.hostname), (ws) => ws.close());
}
