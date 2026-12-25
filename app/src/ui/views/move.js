// Take everything to another copy of the app, or bring it here.
import { el, clear, slot, showToast } from '../dom.js';
import '../../i18n/en-move.js';
import { t } from '../../i18n/en.js';
import { host } from '../../core/host.js';
import { gather, lockFile, openFile, summary, bringIn } from '../../core/portable.js';

const day = (sec) => new Date(sec * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

export function renderMoveView(container, app) {
  let gone = false;
  let file = '';       // the one just made
  let found = null;    // what the opened one holds
  let onAnchor = null; // { at, file }
  let done = null;

  clear(container);
  const make = slot();
  const open = slot();
  container.append(el('h1', {}, t('move.title')), el('p', { class: 'muted' }, t('move.lead')), el('div', { class: 'split even halves' }, make, open));

  const job = (busy, fn) => async (e) => {
    e.preventDefault();
    const btn = e.submitter || e.currentTarget;
    const was = btn.textContent;
    btn.disabled = true;
    if (busy) btn.textContent = busy;
    try { await fn(); } catch (err) { showToast(err?.message || t('common.failed'), true); } finally { btn.disabled = false; btn.textContent = was; draw(); }
  };

  const backedUp = async () => { for (const r of app.identity.identities) if (r.type === 'local') r.backedUp = true; await app.identity.persist(); app.notify('identity'); };

  function makePanel() {
    const pass = el('input', { type: 'password', autocomplete: 'new-password', minlength: '8', required: true, dataset: { testid: 'move-pass' } });
    return el('form', { class: 'panel stack', onSubmit: job(t('move.making'), async () => { file = await lockFile(await gather(app), pass.value); }) },
      el('h2', {}, t('move.makeTitle')), el('label', {}, t('move.pass'), pass), el('p', { class: 'small muted' }, t('move.passNote')),
      el('button', { type: 'submit', class: 'primary', dataset: { testid: 'move-make' } }, t('move.make')),
      file ? el('div', { class: 'note ok stack', role: 'status', dataset: { testid: 'move-ready' } }, el('strong', {}, t('move.ready')),
        el('div', { class: 'pair' },
          el('button', { type: 'button', dataset: { testid: 'move-save' }, onClick: async () => { saveFile(`freeman-market-${new Date().toISOString().slice(0, 10)}.freeman`, file); await backedUp(); } }, t('move.save')),
          host.sol ? el('button', { type: 'button', dataset: { testid: 'move-anchor' }, onClick: job('', async () => { await host.ask('backup', { method: 'POST', body: file }); await backedUp(); showToast(t('move.anchorKept')); await look(); }) }, t('move.toAnchor')) : null)) : null,
      el('p', { class: 'small muted' }, t('move.left')));
  }

  function openPanel() {
    if (done) {
      return el('section', { class: 'panel stack', dataset: { testid: 'move-done' } }, el('h2', {}, t('move.done')), el('p', {}, t('move.doneBody', done)), el('p', { class: 'note' }, t('move.once')),
        el('div', { class: 'pair' }, el('a', { class: 'btn primary', href: '#/listings' }, t('nav.listings')), el('a', { class: 'btn', href: '#/identity' }, t('nav.identity'))));
    }
    if (found) {
      const s = summary(found);
      const settings = el('input', { type: 'checkbox', checked: true, dataset: { testid: 'move-settings' } });
      return el('form', { class: 'panel stack', dataset: { testid: 'move-found' }, onSubmit: job('', async () => {
        done = await bringIn(app, found, { settings: settings.checked });
        found = null;
        app.startNetwork();
        app.restartDmSubscription();
        for (const why of ['identity', 'listing', 'market', 'init']) app.notify(why);
      }) },
      el('h2', {}, t('move.openTitle')), el('p', {}, t('move.found', { when: day(s.made) })),
      el('p', {}, s.accounts.length ? t('move.holds', { names: s.accounts.join(', ') }) : t('move.noAccounts')), el('p', {}, t('move.counts', s)),
      el('label', { class: 'inline' }, settings, t('move.takeSettings')),
      el('p', { class: 'small muted' }, t('move.beside')),
      el('div', { class: 'pair' }, el('button', { type: 'submit', class: 'primary', dataset: { testid: 'move-bring' } }, t('move.bring')), el('button', { type: 'button', onClick: () => { found = null; draw(); } }, t('common.cancel'))));
    }
    const pick = el('input', { type: 'file', accept: '.freeman,application/json,text/plain', dataset: { testid: 'move-file' } });
    const pass = el('input', { type: 'password', autocomplete: 'off', required: true, dataset: { testid: 'move-open-pass' } });
    const anchor = el('input', { type: 'checkbox', dataset: { testid: 'move-from-anchor' }, onChange: (e) => { pick.disabled = e.target.checked; } });
    return el('form', { class: 'panel stack', onSubmit: job(t('move.opening'), async () => {
      const text = anchor.checked ? onAnchor.file : await pick.files?.[0]?.text();
      if (!text) throw new Error(t('move.pickFile'));
      found = await openFile(text, pass.value);
    }) },
    el('h2', {}, t('move.openTitle')),
    onAnchor ? el('label', { class: 'inline' }, anchor, t('move.fromAnchor', { when: day(onAnchor.at) })) : null,
    el('label', {}, t('move.file'), pick), el('label', {}, t('move.openPass'), pass),
    el('button', { type: 'submit', dataset: { testid: 'move-open' } }, t('move.open')));
  }

  async function look() {
    if (!host.sol) return;
    try { onAnchor = await host.ask('backup'); } catch { onAnchor = null; }
    draw();
  }

  function draw() {
    if (gone) return;
    make.show(file, makePanel);
    open.show([Boolean(done), found?.made, onAnchor?.at], openPanel);
  }
  draw();
  look();
  return () => { gone = true; file = ''; found = null; };
}

function saveFile(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
