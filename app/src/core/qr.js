// Local SVG QR code renderer using pinned qrcode-generator (zero external requests).
import qrcode from 'qrcode-generator';

/**
 * Generate a crisp, high-contrast SVG QR code string (safe static path output).
 * Uses error correction level M by default for reliable venue camera scanning.
 */
export function renderQrSvg(text, { label = 'QR code', ecLevel = 'M' } = {}) {
  const qr = qrcode(0, ecLevel);
  qr.addData(String(text));
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const size = count + margin * 2;
  let path = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        path += `M${c + margin},${r + margin}h1v1h-1z`;
      }
    }
  }
  const safeLabel = String(label).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${safeLabel}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
}
