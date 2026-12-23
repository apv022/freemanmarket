// Local SVG QR code renderer using pinned qrcode-generator (zero external requests).
import qrcode from 'qrcode-generator';

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/**
 * @param {string|Array<[string, 'Byte'|'Alphanumeric']>} data  plain text, or parts with their QR mode.
 *   Capital letters and digits take about a third less room in Alphanumeric mode, which means bigger
 *   squares and a faster scan.
 */
export function renderQrSvg(data, { label = 'QR code', ecLevel = 'M' } = {}) {
  const qr = qrcode(0, ecLevel);
  for (const [text, mode] of Array.isArray(data) ? data : [[String(data), 'Byte']]) qr.addData(text, mode);
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const size = count + margin * 2;
  let path = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (!qr.isDark(r, c)) continue;
      let w = 1;
      while (c + w < count && qr.isDark(r, c + w)) w++;
      path += `M${c + margin},${r + margin}h${w}v1h-${w}z`;
      c += w;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(label)}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
}

/** The seller's counter code. The link part keeps its case; the packed sale is capitals and digits. */
export function checkoutQr(url, label) {
  const at = url.indexOf('#p/') + 3;
  return renderQrSvg([[url.slice(0, at), 'Byte'], [url.slice(at), 'Alphanumeric']], { label, ecLevel: 'L' });
}

/** A plain invoice, for scanning straight from a wallet. */
export function invoiceQr(invoice, label) {
  return renderQrSvg([[`LIGHTNING:${invoice.toUpperCase()}`, 'Alphanumeric']], { label, ecLevel: 'M' });
}
