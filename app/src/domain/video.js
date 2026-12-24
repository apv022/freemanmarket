// Videos from a phone's camera (MP4 or MOV), made safe to share without re-encoding them.
//
// A phone writes where it was into the file: a `udta` or `meta` box, a maker's own box, or a whole extra track that
// follows the camera around. Here only the boxes a player needs are kept; anything else is overwritten with zeros in
// place and renamed `free`, the type every player skips. Nothing moves, so the sample tables stay right. A file this
// can't read all the way through is refused, never sent as it came.

const TOP = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide']);
const KEEP = {
  moov: new Set(['mvhd', 'trak']),
  trak: new Set(['tkhd', 'edts', 'mdia']),
  mdia: new Set(['mdhd', 'hdlr', 'minf', 'elng']),
  minf: new Set(['vmhd', 'smhd', 'hdlr', 'dinf', 'stbl']),
};
const HEVC = new Set(['hvc1', 'hev1', 'dvh1', 'dvhe']);

export class VideoError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * Cleans the bytes in place.
 * @param {Uint8Array} bytes
 * @returns {{ mime: string, seconds: number, width: number, height: number, hevc: boolean }}
 */
export function cleanVideo(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  const bad = () => new VideoError('unreadable');
  const big = (at) => { const n = view.getBigUint64(at); if (n > BigInt(bytes.length) * 2n + 0xffffffffn) throw bad(); return Number(n); };

  function boxes(start, end) {
    const out = [];
    for (let at = start; at < end;) {
      if (end - at < 8) throw bad();
      let size = view.getUint32(at);
      let head = 8;
      if (size === 1) { if (end - at < 16) throw bad(); size = big(at + 8); head = 16; }
      if (size === 0) size = end - at;
      if (size < head || at + size > end) throw bad();
      out.push({ type: type(at + 4), at, body: at + head, end: at + size });
      at += size;
    }
    return out;
  }
  const blank = (b) => { bytes.fill(0, b.body, b.end); bytes.set([0x66, 0x72, 0x65, 0x65], b.at + 4); };
  /** The children this kind of box may have. The rest are gone. */
  function only(b, kind) {
    return boxes(b.body, b.end).filter((c) => { if (KEEP[kind].has(c.type)) return true; blank(c); return false; });
  }
  const find = (list, name) => { const b = list.find((x) => x.type === name); if (!b) throw bad(); return b; };
  /** When it was filmed goes too. */
  const forgetTime = (b) => bytes.fill(0, b.body + 4, b.body + 4 + (bytes[b.body] === 1 ? 16 : 8));

  /** A track that is neither picture nor sound, such as the camera's own log: wipe what it points at. */
  function wipeSamples(stbl) {
    const t = boxes(stbl.body, stbl.end);
    const stsz = t.find((x) => x.type === 'stsz');
    const stsc = t.find((x) => x.type === 'stsc');
    const stco = t.find((x) => x.type === 'stco');
    const co64 = t.find((x) => x.type === 'co64');
    const where = stco || co64;
    if (!stsz || !stsc || !where) throw bad();
    const same = view.getUint32(stsz.body + 4);
    const samples = view.getUint32(stsz.body + 8);
    const runs = view.getUint32(stsc.body + 4);
    const chunks = view.getUint32(where.body + 4);
    let sample = 0;
    let run = 0;
    for (let c = 0; c < chunks && sample < samples; c++) {
      while (run + 1 < runs && view.getUint32(stsc.body + 8 + (run + 1) * 12) <= c + 1) run += 1;
      let at = stco ? view.getUint32(where.body + 8 + c * 4) : big(where.body + 8 + c * 8);
      const per = view.getUint32(stsc.body + 8 + run * 12 + 4);
      for (let i = 0; i < per && sample < samples; i++, sample++) {
        const size = same || view.getUint32(stsz.body + 12 + sample * 4);
        if (at + size > bytes.length) throw bad();
        bytes.fill(0, at, at + size);
        at += size;
      }
    }
    if (sample < samples) throw bad();
  }

  try {
    if (bytes.length < 16 || type(4) !== 'ftyp') throw new VideoError('kind');
    const top = boxes(0, bytes.length);
    if (top.some((b) => b.type === 'moof')) throw bad(); // a stream in pieces, not something a phone's camera saves
    const moov = find(top, 'moov');
    find(top, 'mdat');
    const info = { mime: type(8) === 'qt  ' ? 'video/quicktime' : 'video/mp4', seconds: 0, width: 0, height: 0, hevc: false };

    const inMoov = only(moov, 'moov');
    const mvhd = find(inMoov, 'mvhd');
    const long = bytes[mvhd.body] === 1;
    const scale = view.getUint32(mvhd.body + (long ? 20 : 12));
    info.seconds = scale ? (long ? big(mvhd.body + 24) : view.getUint32(mvhd.body + 16)) / scale : 0;
    forgetTime(mvhd);

    let pictures = 0;
    for (const trak of inMoov.filter((b) => b.type === 'trak')) {
      const inTrak = only(trak, 'trak');
      const mdia = find(inTrak, 'mdia');
      const inMdia = only(mdia, 'mdia');
      const kind = type(find(inMdia, 'hdlr').body + 8);
      const inMinf = only(find(inMdia, 'minf'), 'minf');
      const stbl = find(inMinf, 'stbl');
      if (kind !== 'vide' && kind !== 'soun') { wipeSamples(stbl); blank(trak); continue; }
      const tkhd = find(inTrak, 'tkhd');
      forgetTime(tkhd);
      forgetTime(find(inMdia, 'mdhd'));
      if (kind === 'vide') {
        pictures += 1;
        const at = tkhd.end - 8;
        info.width = view.getUint32(at) >>> 16;
        info.height = view.getUint32(at + 4) >>> 16;
        // Held upright, a phone still films sideways and adds a quarter turn.
        if (view.getInt32(tkhd.end - 8 - 36) === 0) [info.width, info.height] = [info.height, info.width];
        const stsd = find(boxes(stbl.body, stbl.end), 'stsd');
        info.hevc = HEVC.has(type(stsd.body + 12));
      }
    }
    if (!pictures) throw bad();
    // Last, so that a file that turned out unreadable above is never half done and used.
    for (const b of top) if (!TOP.has(b.type) || b.type === 'free' || b.type === 'skip' || b.type === 'wide') blank(b);
    return info;
  } catch (err) {
    if (err instanceof VideoError) throw err;
    throw bad();
  }
}
