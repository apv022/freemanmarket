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
  box.textContent = String(message || '');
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

export function playPaidChime({ enabled = true } = {}) {
  const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try { navigator.vibrate([80, 40, 140]); } catch { /* ignore */ }
  }
  if (!enabled || typeof window === 'undefined') return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const now = ctx.currentTime;
    const freqs = [523.25, 659.25, 783.99]; // Clean C-E-G triad chime
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.001, now + idx * 0.08);
      gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.08 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.08);
      osc.stop(now + idx * 0.08 + 0.38);
    });
    setTimeout(() => ctx.close().catch(() => {}), 900);
  } catch { /* audio may require prior user gesture on iOS */ }
}

export function showPaidCelebration({
  title = t('item.paidTitle'),
  subtitle = '',
  detail = '',
  rehearsal = false,
  manual = false,
  soundEnabled = true,
  actions = [],
}) {
  const overlay = document.getElementById('paid-overlay');
  if (!overlay) return;
  playPaidChime({ enabled: soundEnabled });
  clear(overlay);

  const actionNodes = el('div', { class: 'paid-actions' });
  for (const act of actions) {
    const btn = el('button', {
      type: 'button',
      class: act.secondary ? 'secondary' : '',
      onClick: () => {
        hidePaidCelebration();
        act.onClick?.();
      },
    }, act.label);
    actionNodes.appendChild(btn);
  }
  if (!actions.length) {
    actionNodes.appendChild(el('button', { type: 'button', onClick: hidePaidCelebration }, t('common.close')));
  }

  overlay.append(...[
    rehearsal ? el('div', { class: 'pill warn' }, t('inperson.rehearsalBanner')) : null,
    el('div', { class: 'paid-mark', 'aria-hidden': 'true' }, '✓'),
    el('h1', { id: 'paid-title' }, title),
    subtitle ? el('p', {}, subtitle) : null,
    detail ? el('p', { class: 'small' }, detail) : null,
    manual ? el('p', { class: 'small' }, t('item.paidManualNote')) : null,
    actionNodes,
  ].filter(Boolean));
  overlay.classList.remove('hidden');
  actionNodes.querySelector('button')?.focus();
}

export function hidePaidCelebration() {
  const overlay = document.getElementById('paid-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  clear(overlay);
}

export function formatCountdown(expiresAtSec, nowSec = Math.floor(Date.now() / 1000)) {
  const diff = Math.max(0, Math.floor(expiresAtSec - nowSec));
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
