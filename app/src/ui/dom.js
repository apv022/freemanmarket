// Safe DOM helpers (zero untrusted innerHTML), clipboard copy with iOS fallback,
// toast notifications, and the unmistakable Paid celebration overlay.
import { t } from '../i18n/en.js';

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = String(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required' || k === 'hidden' || k === 'readOnly' || k === 'multiple') {
        node[k] = Boolean(v);
      } else if (k === 'value') {
        node.value = String(v);
      } else {
        node.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/**
 * Parse a strictly trusted static SVG (icon or locally generated QR code) safely via DOMParser.
 */
export function trustedSvg(svgString) {
  const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg') return el('span');
  return document.importNode(svg, true);
}

let toastTimer = null;
export function showToast(message, isError = false) {
  const box = document.getElementById('toast');
  if (!box) return;
  box.textContent = String(message || '').replace(/^[A-Z]+_[A-Z_]+: /, ''); // the code in front is for us
  box.classList.toggle('err', Boolean(isError));
  box.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), isError ? 5200 : 3200);
}

/**
 * Copy text inside a user gesture with fallback for older/restricted Safari contexts.
 */
export async function copyText(text) {
  const s = String(text || '');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(s);
      showToast(t('common.copied'));
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) {
      showToast(t('common.copied'));
      return true;
    }
  } catch { /* ignore */ }
  showToast(t('common.copyFailed'), true);
  return false;
}

/**
 * A piece of the page that is only rebuilt when what it shows changes. Without this, every relay message
 * redraws the screen under someone's thumb.
 */
export function slot(attrs = {}) {
  const node = el('div', attrs);
  let last;
  node.show = (key, build) => {
    const k = JSON.stringify(key, (_, v) => (typeof v === 'bigint' ? String(v) : v));
    if (k === last) return node;
    last = k;
    clear(node);
    const made = build();
    node.append(...[made].flat(Infinity).filter(Boolean));
    return node;
  };
  return node;
}

// Phones only allow sound after a touch, so open the audio on the first tap and keep it.
let audio = null;
export function primeAudio() {
  const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (!AC) return;
  const wake = () => {
    try {
      audio = audio || new AC();
      if (audio.state !== 'running') audio.resume();
    } catch { /* no sound on this device */ }
  };
  window.addEventListener('pointerdown', wake, { passive: true });
}

/** Two soft notes for an order that has news. Nothing like the Paid sound. */
export function playNudge({ enabled = true } = {}) {
  if (!enabled || typeof window === 'undefined') return;
  try { navigator.vibrate?.(120); } catch { /* ignore */ }
  if (!audio) return;
  try {
    audio.resume?.();
    const now = audio.currentTime + 0.02;
    [[440, 0], [587.33, 0.16]].forEach(([f, at]) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.16, now + at + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.4);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.45);
    });
  } catch { /* sound is a bonus */ }
}

export function playPaidChime({ enabled = true } = {}) {
  if (!enabled || typeof window === 'undefined') return;
  try { navigator.vibrate?.([90, 50, 160]); } catch { /* ignore */ }
  if (!audio) return;
  try {
    audio.resume?.();
    const now = audio.currentTime + 0.02;
    [[523.25, 0], [659.25, 0.1], [783.99, 0.2], [1046.5, 0.32]].forEach(([f, at]) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'triangle';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.32, now + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.5);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.55);
    });
  } catch { /* sound is a bonus */ }
}

/**
 * The full-screen Paid moment. A practice sale never gets the green screen or the tick: it is striped,
 * says PRACTICE first, and plays no sound.
 */
export function showPaid({ amount = '', title = '', note = '', warn = '', rehearsal = false, manual = false, sound = true, actions = [] }) {
  const overlay = document.getElementById('paid-overlay');
  if (!overlay) return;
  if (!rehearsal) playPaidChime({ enabled: sound });
  clear(overlay);
  overlay.classList.toggle('practice', rehearsal);
  const buttons = actions.map((a) => el(a.href ? 'a' : 'button', {
    ...(a.href ? { href: a.href } : { type: 'button' }),
    class: a.secondary ? 'btn secondary' : 'btn',
    dataset: a.testid ? { testid: a.testid } : {},
    onClick: () => { hidePaid(); a.onClick?.(); },
  }, a.label));
  overlay.append(...[
    rehearsal ? el('div', { class: 'practice-tag' }, t('practice.tag')) : el('div', { class: 'paid-mark', 'aria-hidden': 'true' }, trustedSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.8 4.6 4.6L19.4 7.4"/></svg>')),
    el('h1', { id: 'paid-title', dataset: { testid: 'paid-title' } }, rehearsal ? t('practice.paid') : manual ? t('paid.manual') : t('paid.title')),
    amount ? el('p', { class: 'paid-amount' }, amount) : null,
    title ? el('p', { class: 'paid-item' }, title) : null,
    note ? el('p', { class: 'paid-note' }, note) : null,
    warn ? el('p', { class: 'paid-warn' }, warn) : null,
    el('div', { class: 'paid-actions' }, buttons),
  ].filter(Boolean));
  overlay.classList.remove('hidden');
  window.freemanTheme?.cover(rehearsal ? '#ffc400' : '#08713a'); // to the very top of the screen
  buttons[0]?.focus({ preventScroll: true });
}

export function hidePaid() {
  const overlay = document.getElementById('paid-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  window.freemanTheme?.cover('');
  clear(overlay);
}

export function formatCountdown(expiresAtSec, nowSec = Math.floor(Date.now() / 1000)) {
  const diff = Math.max(0, Math.floor(expiresAtSec - nowSec));
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
