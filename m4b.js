// Read title, author, cover and chapters straight from an .m4b/.m4a, for books added without a read-along file.
async function bytes(file, at, n) { return new DataView(await file.slice(at, at + n).arrayBuffer()); }
async function* boxes(file, start, end) {
  let at = start;
  while (at + 8 <= end) {
    const h = await bytes(file, at, 16);
    let size = h.getUint32(0), head = 8;
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    if (size === 1) { size = Number(h.getBigUint64(8)); head = 16; }
    if (size === 0) size = end - at;
    if (size < 8) return;
    yield { type, at, head, size };
    at += size;
  }
}
async function find(file, start, end, path) {
  for await (const b of boxes(file, start, end)) {
    if (b.type !== path[0]) continue;
    if (path.length === 1) return b;
    const skip = b.type === 'meta' ? 4 : 0;               // 'meta' is a full box
    return find(file, b.at + b.head + skip, b.at + b.size, path.slice(1));
  }
}
const utf8 = new TextDecoder();
export async function readM4B(file) {
  const out = { chapters: [] };
  try {
    const moov = await find(file, 0, file.size, ['moov']);
    if (!moov) return out;
    const buf = new Uint8Array(await file.slice(moov.at, moov.at + moov.size).arrayBuffer());
    const mem = new File([buf], 'moov');                    // search the (small) moov box in memory
    const chpl = await find(mem, 8, buf.length, ['udta', 'chpl']);
    if (chpl) {
      const v = new DataView(buf.buffer, chpl.at + chpl.head, chpl.size - chpl.head);
      let p = 8; const n = v.getUint8(p++);
      for (let i = 0; i < n && p < v.byteLength; i++) {
        const start = Number(v.getBigUint64(p)) / 1e7; p += 8;
        const len = v.getUint8(p++);
        out.chapters.push({ title: utf8.decode(new Uint8Array(buf.buffer, chpl.at + chpl.head + p, len)), start });
        p += len;
      }
    }
    const ilst = await find(mem, 8, buf.length, ['udta', 'meta', 'ilst']);
    if (ilst) for await (const b of boxes(mem, ilst.at + ilst.head, ilst.at + ilst.size)) {
      const data = await find(mem, b.at + b.head, b.at + b.size, ['data']);
      if (!data) continue;
      const body = buf.slice(data.at + 16, data.at + data.size);
      if (b.type === '©nam') out.title = utf8.decode(body);
      else if (b.type === '©alb') out.album = utf8.decode(body);
      else if (b.type === '©ART') out.author = utf8.decode(body);
      else if (b.type === 'covr') out.coverBlob = new Blob([body], { type: body[0] === 0x89 ? 'image/png' : 'image/jpeg' });
    }
  } catch (e) { console.warn('m4b read failed', e); }
  return out;
}
