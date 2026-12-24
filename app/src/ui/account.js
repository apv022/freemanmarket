// Who are you selling as? The one place that signs someone in or makes them an account, used by every page
// that needs a seller. It always asks for an account they already have, and makes one only when they say
// they have none. Buying never comes through here.
import { el, slot, copyText, showToast, trustedSvg } from './dom.js';
import { t } from '../i18n/en.js';
import { buildNostrConnectSession } from '../domain/identity.js';
import { renderQrSvg } from '../core/qr.js';

const WAIT_MS = 10 * 60 * 1000; // long enough to go and install a signer app
const PHONE = /Android|iPhone|iPad/i;

/**
 * @param {object} o  { onDone(record), screen: 'ask' | 'ways' | 'bring' }  the others skip the question
 */
export function accountPicker(app, { onDone, screen = 'ask' }) {
  const first = screen;
  let session = null;
  let waiting = false;
  let gone = false;
  const node = slot({ class: 'account-picker', dataset: { testid: 'account-picker' } });
  const go = (next) => { screen = next; draw(); };
  const hasExtension = () => typeof window.nostr?.getPublicKey === 'function';

  async function signedIn(job) {
    const rec = await job();
    if (gone) return;
    gone = true;
    const here = node.isConnected; // they may have gone to another page while the signer app was thinking
    await Promise.race([app.welcomeAccount(rec), new Promise((r) => setTimeout(r, 2500))]); // their name, if it comes quickly
    showToast(t('account.hello', { name: rec.name }));
    if (here && node.isConnected) onDone(rec);
  }

  /** A signer app answers over a relay, so listen before the link opens it. */
  function listen() {
    if (waiting) return;
    waiting = true;
    const mine = session;
    signedIn(() => app.identity.connectNip46NostrConnect(mine, app.pool, WAIT_MS)).catch((err) => {
      if (gone || mine !== session) return;
      waiting = false;
      session = null;
      if (node.isConnected && !/^Timed out/.test(err.message)) showToast(plain(err), true);
      if (node.isConnected) draw();
    });
    setTimeout(draw, 300); // after the tap has opened the app
  }

  const back = (to) => el('button', { type: 'button', class: 'link', onClick: () => go(to) }, t('common.back'));

  function ask() {
    return [
      el('h2', {}, t('account.ask')),
      el('p', { class: 'muted' }, t('account.askWhy')),
      el('button', { type: 'button', class: 'primary big', dataset: { testid: 'acct-have' }, onClick: tap(async () => (hasExtension() ? signedIn(() => app.identity.connectNip07()) : go('ways'))) },
        t(hasExtension() ? 'account.haveHere' : 'account.have')),
      hasExtension() ? el('button', { type: 'button', class: 'big', onClick: () => go('ways') }, t('account.otherWays')) : null,
      el('button', { type: 'button', class: 'big', dataset: { testid: 'acct-none' }, onClick: () => go('new') }, t('account.none')),
      el('button', { type: 'button', class: 'link', dataset: { testid: 'acct-bring' }, onClick: () => go('bring') }, t('account.bringAsk')),
    ];
  }

  const keyField = () => el('input', { type: 'password', autocomplete: 'off', placeholder: 'ncryptsec1… or nsec1…', dataset: { testid: 'nsec-input' } });
  const passField = () => el('input', { type: 'password', autocomplete: 'off', dataset: { testid: 'nsec-pass-input' } });
  const openKey = (secret, pass, cls = '') => el('button', { type: 'button', class: cls, dataset: { testid: 'import-secret-btn' }, onClick: tap(() => signedIn(() => app.identity.importSecret(secret.value, { backupPassword: pass.value })), t('identity.unlocking')) }, t('identity.importKeyBtn'));

  /** They already sell from another phone or computer. An account lives where it was made until someone moves it. */
  function bring() {
    const secret = keyField();
    const pass = passField();
    return [
      el('h2', {}, t('account.bringTitle')),
      el('p', { class: 'muted' }, t('account.bringWhy')),
      el('ol', { class: 'bring' }, el('li', {}, t('account.bring1')), el('li', {}, t('account.bring2')), el('li', {}, t('account.bring3'))),
      el('label', {}, t('account.bringBackup'), secret), el('label', {}, t('identity.nsecPasswordLabel'), pass),
      openKey(secret, pass, 'primary big'),
      el('div', { class: 'row between' },
        first === 'bring' ? el('span') : back(first),
        el('button', { type: 'button', class: 'link', dataset: { testid: 'bring-signer' }, onClick: () => go('ways') }, t('account.bringSigner'))),
    ];
  }

  function ways() {
    const phone = PHONE.test(navigator.userAgent);
    if (!phone && !waiting) queueMicrotask(listen); // a code on screen can be scanned at any moment
    const qr = () => el('div', { class: 'qr-box' }, trustedSvg(renderQrSvg(session.uri, { label: t('account.scan') })));
    const bunker = el('input', { type: 'text', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'bunker://…', 'aria-label': t('account.bunker'), dataset: { testid: 'bunker-input' } });
    const secret = keyField();
    const pass = passField();
    return [
      el('h2', {}, t('account.waysTitle')),
      hasExtension() ? el('button', { type: 'button', class: 'primary big', dataset: { testid: 'nip07-btn' }, onClick: tap(() => signedIn(() => app.identity.connectNip07())) }, t('account.browser')) : null,
      phone
        ? el('a', { class: hasExtension() ? 'btn big' : 'btn primary big', href: session.uri, dataset: { testid: 'nostrconnect-btn' }, onClick: listen }, t(waiting ? 'account.openAgain' : 'account.openSigner'))
        : null,
      waiting ? el('p', { class: 'live', role: 'status', dataset: { testid: 'signer-waiting' } }, el('span', { class: 'pulse', 'aria-hidden': 'true' }), t('account.waiting')) : null,
      el('p', { class: 'small muted' }, t(phone ? 'account.signerHint' : 'account.scanHint')),
      phone ? null : [qr(), el('button', { type: 'button', class: 'small', onClick: () => copyText(session.uri) }, t('account.copyLink'))],
      el('details', { class: 'disclosure', dataset: { testid: 'bunker-panel' } }, el('summary', {}, t('account.bunker')),
        el('p', { class: 'small muted' }, t('account.bunkerHint')), bunker,
        el('button', { type: 'button', dataset: { testid: 'bunker-btn' }, onClick: tap(() => signedIn(() => app.identity.connectNip46Bunker(bunker.value, app.pool))) }, t('identity.nip46ConnectBtn'))),
      el('details', { class: 'disclosure', dataset: { testid: 'restore-panel' } }, el('summary', {}, t('account.key')),
        el('p', { class: 'note warn' }, t('identity.nsecWarning')),
        el('label', {}, t('identity.nsecLabel'), secret), el('label', {}, t('identity.nsecPasswordLabel'), pass),
        openKey(secret, pass)),
      el('div', { class: 'row between' },
        first === 'ways' ? el('span') : back(first),
        el('button', { type: 'button', class: 'link', dataset: { testid: 'acct-none' }, onClick: () => go('new') }, t('account.noneShort'))),
    ];
  }

  function fresh() {
    const name = el('input', { type: 'text', autocomplete: 'nickname', required: true, maxlength: '40', placeholder: t('setup.namePh'), dataset: { testid: 'setup-name' } });
    return el('form', {
      class: 'stack',
      onSubmit: async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button[type=submit]');
        if (btn.disabled) return;
        btn.disabled = true;
        try { const rec = await app.openShop(name.value); gone = true; onDone(rec); } catch (err) { btn.disabled = false; showToast(err.message, true); }
      },
    },
    el('h2', {}, t('account.newTitle')), el('p', { class: 'muted' }, t('account.newWhy')),
    el('label', {}, t('setup.name'), name),
    el('button', { type: 'submit', class: 'primary big', dataset: { testid: 'setup-name-go' } }, t('account.make')),
    back(first));
  }

  function draw() {
    if (gone) return;
    if (screen === 'ways' && !session) session = buildNostrConnectSession({ relays: app.settings.relays, url: location.origin });
    node.show([screen, waiting, session?.secret, hasExtension()], { ask, ways, bring, new: fresh }[screen]);
  }
  draw();
  setTimeout(draw, 700); // extensions can turn up a moment after the page
  return node;
}

function tap(fn, busyText = '') {
  return async (e) => {
    const btn = e.currentTarget;
    const was = btn.textContent;
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    try { await fn(); } catch (err) { showToast(plain(err), true); } finally { btn.disabled = false; btn.textContent = was; }
  };
}

function plain(err) {
  const m = String(err?.message || t('common.failed'));
  return m.replace(/^[A-Z_]+: /, '');
}
