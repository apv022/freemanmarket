// Another account on this phone has something here. Say so, and offer the one tap that gets there.
import { el, showToast } from './dom.js';
import { t } from '../i18n/en.js';
import { avatar } from './avatar.js';

export async function switchTo(app, rec) {
  await app.useAccount(rec.id);
  showToast(t('account.hello', { name: rec.name }));
}

/** One row per account. `words(name, n)` says what it has. */
export function elsewhere(app, others, words) {
  return others.map(({ rec, n }) => el('div', { class: 'note elsewhere', dataset: { testid: 'elsewhere', npub: rec.npub } },
    avatar(app, rec, 'sm'), el('span', {}, words(rec.name, n)),
    el('button', { type: 'button', class: 'small', dataset: { testid: 'elsewhere-switch' }, onClick: () => switchTo(app, rec) }, t('account.switchTo'))));
}

/** With more than one account on the phone, say whose page this is. */
export function whose(app, words) {
  const rec = app.identity.getActiveRecord();
  return rec && app.identity.canSign(rec) && app.myPubkeys().length > 1 ? el('p', { class: 'selling-as', dataset: { testid: 'whose' } }, avatar(app, rec, 'sm'), t(words, { name: rec.name })) : null;
}
