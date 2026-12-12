// Everything the app keeps lives on the phone:
// audio files in the browser's private file storage (OPFS), the rest in IndexedDB.
const DB = 'shelf', VER = 1;
let dbp;
function db() {
  return dbp ??= new Promise((ok, no) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('books', { keyPath: 'id' });
      d.createObjectStore('texts', { keyPath: 'id' });          // read-along passages, kept apart so the library loads fast
      d.createObjectStore('audio', { keyPath: 'id' });          // fallback when OPFS can't write
      d.createObjectStore('notes', { keyPath: 'id' }).createIndex('book', 'book');
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction(store, mode), s = t.objectStore(store);
    let out; const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => ok(out);
    t.onerror = t.onabort = () => no(t.error);
  });
}
export const get = (store, id) => tx(store, 'readonly', s => s.get(id));
export const put = (store, v) => tx(store, 'readwrite', s => s.put(v));
export const del = (store, id) => tx(store, 'readwrite', s => s.delete(id));
export const all = store => tx(store, 'readonly', s => s.getAll());
export const notesOf = book => tx('notes', 'readonly', s => s.index('book').getAll(book));

const fname = id => `${id}.audio`;
async function opfs() { return navigator.storage?.getDirectory?.(); }

// Copy a picked file into app storage, streaming so a 300 MB book never sits in memory.
export async function saveAudio(id, file, onProgress) {
  const root = await opfs().catch(() => null);
  if (root) {
    try {
      const fh = await root.getFileHandle(fname(id), { create: true });
      const w = await fh.createWritable();
      let done = 0;
      const count = new TransformStream({
        transform(chunk, c) { done += chunk.byteLength; onProgress?.(done / file.size); c.enqueue(chunk); },
      });
      await file.stream().pipeThrough(count).pipeTo(w);
      return 'opfs';
    } catch (e) {
      console.warn('OPFS write failed, using IndexedDB', e);   // e.g. Safari without createWritable
      await root.removeEntry(fname(id)).catch(() => {});      // don't leave an empty file that getAudio would return
    }
  }
  onProgress?.(0.5);
  await put('audio', { id, blob: file });
  onProgress?.(1);
  return 'idb';
}
export async function getAudio(id) {
  const root = await opfs().catch(() => null);
  if (root) {
    try { const f = await (await root.getFileHandle(fname(id))).getFile(); if (f.size) return f; } catch {}
  }
  return (await get('audio', id))?.blob;
}
export async function removeAudio(id) {
  const root = await opfs().catch(() => null);
  if (root) await root.removeEntry(fname(id)).catch(() => {});
  await del('audio', id).catch(() => {});
}
export async function persist() {
  try { if (!(await navigator.storage.persisted())) await navigator.storage.persist(); } catch {}
}
