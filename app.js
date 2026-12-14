import * as S from './store.js';
import { zip } from './zip.js';
import { readM4B } from './m4b.js';

const $ = s => document.querySelector(s);
const audio = new Audio();
audio.preload = 'auto';
audio.preservesPitch = true;
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const BACK = 15, FWD = 30;

let books = [];          // library records
let cur = null;          // { book, passages, pages, urls, part }
let notes = [];          // notes of the open book
let nowIdx = -1, shownPage = -1, following = true, chIdx = -1, scrubbing = false, lastTouch = 0, lastSave = 0;

/* ---------------- helpers ---------------- */
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function clock(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}
function left(s) {
  s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.round(s / 60) % 60;
  return h ? `${h}h ${m}m` : `${Math.max(1, Math.round(s / 60))}m`;
}
function stamp(s) { // 3735 -> "1h02m15s"
  s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}h${String(m).padStart(2, '0')}m${x}s` : `${m}m${x}s`;
}
function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const words = t => t.split(/\s+/).filter(Boolean).length;
const setP = (el, frac) => el.style.setProperty('--p', `${Math.max(0, Math.min(1, frac)) * 100}%`);

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), ms);
}
function busy(text, frac) {
  $('#busy').hidden = text == null;
  if (text != null) { $('#busyText').textContent = text; $('#busyBar').style.width = `${(frac ?? 0) * 100}%`; }
}

/* ---------------- sheet ---------------- */
let sheetClose = null;
function sheet(html, { onClose, sticky } = {}) {
  sheetClose?.(true);
  const el = $('#sheet'), scrim = $('#scrim');
  el.innerHTML = html; el.hidden = scrim.hidden = false; el.classList.remove('out');
  const close = (instant) => {
    if (sheetClose !== close) return;
    sheetClose = null; onClose?.();
    if (instant === true) { el.hidden = scrim.hidden = true; return; }
    el.classList.add('out'); scrim.hidden = true;
    setTimeout(() => { if (!sheetClose) el.hidden = true; }, 240);
  };
  scrim.onclick = sticky ? null : () => close();
  sheetClose = close;
  return { el, close };
}
function confirmSheet(title, sub, yes, danger = true) {
  return new Promise(ok => {
    const { el, close } = sheet(`<h3>${esc(title)}</h3><p class="sub">${sub}</p>
      <div class="row"><button class="pill" data-a="no">Cancel</button><button class="pill ${danger ? 'danger' : 'primary'}" data-a="yes">${esc(yes)}</button></div>`,
      { onClose: () => ok(false) });
    el.onclick = e => { const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return; if (a === 'yes') { ok(true); } close(); };
  });
}

/* ---------------- accent color from the cover ---------------- */
async function accentFrom(src) {
  if (!src) return null;
  try {
    const img = new Image(); img.src = src; await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = 24;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, 24, 24);
    const d = g.getImageData(0, 0, 24, 24).data;
    let best = null, score = -1;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, gg = d[i + 1] / 255, b = d[i + 2] / 255, mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
      const s = mx ? (mx - mn) / mx : 0, sc = s * mx * mx;   // bright, vivid pixels win (cover lettering over cover background)
      if (sc > score && mx > 0.25) { score = sc; best = [r, gg, b]; }
    }
    if (!best) return null;
    // to HSL, then lift to a bright, readable accent
    const [r, gg, b] = best, mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), l = (mx + mn) / 2, dd = mx - mn;
    let h = 0;
    if (dd) h = mx === r ? ((gg - b) / dd) % 6 : mx === gg ? (b - r) / dd + 2 : (r - gg) / dd + 4;
    h = Math.round(h * 60 + 360) % 360;
    const s = dd ? dd / (1 - Math.abs(2 * l - 1)) : 0;
    return `hsl(${h} ${Math.round(Math.max(0.55, Math.min(0.85, s)) * 100)}% 66%)`;
  } catch { return null; }
}
async function applyTheme(book) {
  const a = book?.accent ?? (book ? (book.accent = await accentFrom(book.cover)) : null);
  document.documentElement.style.setProperty('--accent', a || '#f0b35b');
  const bg = $('#bg');
  if (book?.cover) { bg.style.backgroundImage = `url("${book.cover}")`; bg.classList.add('has-cover'); }
  else { bg.style.backgroundImage = ''; bg.classList.remove('has-cover'); }
}

/* ---------------- library ---------------- */
const coverHTML = b => b.cover ? `<img src="${b.cover}" alt="" loading="lazy">` : `<div class="fallback-cover">${esc(b.title)}</div>`;
const progress = b => b.duration ? (b.pos || 0) / b.duration : 0;

async function renderLibrary() {
  books = (await S.all('books')).sort((a, b) => (b.last || b.added) - (a.last || a.added));
  $('#empty').hidden = books.length > 0;
  const recent = books.find(b => b.pos > 5 && progress(b) < 0.995);
  $('#hero').innerHTML = recent ? `
    <div class="hero" style="--hero-img:url('${recent.cover || ''}')">
      ${recent.cover ? `<img src="${recent.cover}" alt="">` : ''}
      <div class="meta">
        <p class="eyebrow">Continue listening</p>
        <h2>${esc(recent.title)}</h2>
        <p class="sub">${esc(chapterAt(recent, recent.pos)?.title || '')}</p>
        <p class="sub">${left((recent.duration - recent.pos) / (recent.rate || 1))} left · ${Math.round(progress(recent) * 100)}%</p>
        <button class="pill primary go" data-open="${recent.id}"><svg><use href="#i-play"/></svg>Resume</button>
      </div>
    </div>` : '';
  $('#books').innerHTML = books.map((b, i) => `
    <button class="book" data-open="${b.id}" style="animation-delay:${i * 40}ms">
      <div class="cover">${coverHTML(b)}${b.pos > 5 ? `<div class="prog"><i style="width:${progress(b) * 100}%"></i></div>` : ''}</div>
      <b>${esc(b.title)}</b>
      <span>${b.pos > 5 ? `${left((b.duration - b.pos) / (b.rate || 1))} left` : b.duration ? left(b.duration) : ''}${b.hasText ? ' · text' : ''}</span>
    </button>`).join('');
  updateMini();
  if (!cur) applyTheme(recent || books[0]);
}
document.addEventListener('click', e => {
  const id = e.target.closest('[data-open]')?.dataset.open;
  if (id) openBook(id, e.target.closest('.go') != null);
});
function updateMini() {
  const show = cur && !$('#library').hidden;
  $('#mini').hidden = !show;
  if (!show) return;
  $('#miniCover').src = cur.book.cover || 'icons/icon-192.png';
  $('#miniTitle').textContent = cur.book.title;
  $('#miniSub').textContent = chapterAt(cur.book, pos())?.title || '';
  $('#miniPlay use').setAttribute('href', audio.paused ? '#i-play' : '#i-pause');
}
$('#mini').onclick = e => { if (e.target.closest('#miniPlay')) { toggle(); return; } openBook(cur.book.id); };

/* ---------------- import ---------------- */
const AUDIO_RE = /\.(m4b|m4a|mp3|aac|mp4|ogg|opus|oga|wav|flac)$/i;
const base = n => n.replace(/\.readalong\.json$/i, '').replace(/\.[^.]+$/, '');
const pick = () => { const p = $('#picker'); p.value = ''; p.click(); };
$('#addBtn').onclick = $('#addBtn2').onclick = pick;
$('#picker').onchange = e => importFiles([...e.target.files]);

async function importFiles(files) {
  if (!files.length) return;
  const audios = files.filter(f => AUDIO_RE.test(f.name) || f.type.startsWith('audio/'));
  const texts = [];
  for (const f of files.filter(f => /\.json$/i.test(f.name))) {
    try { const j = JSON.parse(await f.text()); if (j.passages) texts.push({ base: base(f.name), j }); else toast(`${f.name} isn't a read-along file`); }
    catch { toast(`Couldn't read ${f.name}`); }
  }
  await S.persist();
  let added = 0, lastId = null;
  if (audios.length > 1) {                               // several audio files picked together are one book
    const t = texts.length === 1 ? texts.pop() : null;
    try { lastId = await addParts(audios, t?.j); added++; }
    catch (err) { console.error(err); busy(null); toast(`Couldn't add these files: ${err.message}`, 4500); }
  } else for (const f of audios) {
    const t = texts.find(x => x.base === base(f.name)) || (audios.length === 1 && texts.length === 1 ? texts[0] : null);
    if (t) texts.splice(texts.indexOf(t), 1);
    try { lastId = await addBook(f, t?.j); added++; }
    catch (err) { console.error(err); busy(null); toast(`Couldn't add ${f.name}`, 3500); }
  }
  // text files picked on their own: attach to a book already on the shelf
  for (const t of texts) {
    const all = await S.all('books');
    const b = all.find(b => b.fileBase === t.base) || all.find(b => b.title === t.j.title);
    if (!b) { toast(`No book matches ${t.base}`, 3500); continue; }
    const open = cur?.book.id === b.id, wasPlaying = open && !audio.paused;
    if (open) closeBook();                               // saves the position first, so it can't overwrite what we attach
    const fresh = await S.get('books', b.id);
    await attachText(fresh, t.j); await S.put('books', fresh); added++; lastId = b.id;
    if (open) await openBook(b.id, wasPlaying);
  }
  busy(null);
  await renderLibrary();
  if (added) toast(added === 1 ? 'Book added' : `${added} items added`);
  if (!audios.length && !texts.length && !added) toast('Pick an audiobook file (.m4b or .mp3)', 3200);
}

// "The Golden Rules (Chatterbox voice).m4b" keeps its "(Chatterbox voice)" so two versions of a book stay apart
const niceTitle = (fileBase, meta) => meta && fileBase?.startsWith(meta) && fileBase.length > meta.length ? fileBase : (meta || fileBase);
async function attachText(book, j) {
  book.hasText = true;
  book.title = niceTitle(book.fileBase, j.title) || book.title; book.author = j.author || book.author;
  if (j.cover) { book.cover = j.cover; book.accent = null; }
  if (j.chapters?.length) book.chapters = j.chapters;
  if (j.duration) book.duration = j.duration;
  await S.put('texts', { id: book.id, passages: j.passages });
}

async function addBook(file, text) {
  const fileBase = base(file.name);
  const id = 'b' + hash(fileBase + file.size);
  const old = await S.get('books', id);
  const book = old || { id, title: fileBase, author: '', added: Date.now(), pos: 0, rate: 1, chapters: [] };
  Object.assign(book, { fileBase, ext: (file.name.split('.').pop() || '').toLowerCase(), size: file.size });
  busy(`Copying “${text?.title || fileBase}” to the app…`, 0);
  if (cur?.book.id === id) closeBook();
  await S.saveAudio(id, file, f => busy(`Copying “${text?.title || fileBase}” to the app…`, f));
  if (!text || !book.cover) {
    busy('Reading chapters…', 1);
    const m = await readM4B(file);
    if (!old) { book.title = niceTitle(fileBase, m.title); book.author = m.author || ''; }
    if (m.chapters.length && !book.chapters.length) book.chapters = m.chapters;
    if (m.coverBlob && !book.cover) book.cover = await shrinkCover(m.coverBlob);
  }
  if (text) await attachText(book, text);
  if (!book.duration) book.duration = await durationOf(await S.getAudio(id));
  if (!book.chapters.length) book.chapters = [{ title: book.title, start: 0 }];
  await S.put('books', book);
  return id;
}
// Several audio files picked in one go become one book: sorted by name, one chapter per file.
// Each file is kept as its own part; the player strings them together on one timeline.
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
function commonTitle(names) {
  let p = names[0];
  for (const n of names) while (p && !n.toLowerCase().startsWith(p.toLowerCase())) p = p.slice(0, -1);
  // "My Book - Chapter 0" -> "My Book"
  p = p.replace(/[\s\-_.,:#(\[]*(?:\b(?:chapter|part|book|ch|pt|track|disc|cd|vol|volume)[\s\-_.#]*)?\d*$/i, '').trim();
  return p.length >= 3 ? p : '';
}
async function addParts(files, text) {
  files = [...files].sort(byName);
  const names = files.map(f => base(f.name));
  const id = 'b' + hash(files.map(f => f.name + f.size).join('|'));
  const old = await S.get('books', id);
  const book = old || { id, title: '', author: '', added: Date.now(), pos: 0, rate: 1 };
  if (cur?.book.id === id) closeBook();
  const total = files.reduce((n, f) => n + f.size, 0) || 1;
  const parts = [], chapters = [];
  let start = 0, done = 0, album = '', author = '', coverBlob = null;
  try {
    for (const [i, f] of files.entries()) {
      const pid = `${id}.p${i}`, ext = (f.name.split('.').pop() || '').toLowerCase();
      const label = `Copying file ${i + 1} of ${files.length} to the app…`;
      busy(label, done / total);
      parts.push({ id: pid, ext, name: names[i], start, dur: 0 });
      await S.saveAudio(pid, f, fr => busy(label, (done + fr * f.size) / total));
      done += f.size;
      const m = /^(m4b|m4a|mp4)$/.test(ext) ? await readM4B(f) : { chapters: [] };
      const stored = await S.getAudio(pid);
      const dur = await durationOf(stored.slice(0, stored.size, audioType(ext, stored)));
      if (!dur) throw new Error(`can't read ${f.name}`);
      parts[i].dur = dur;
      album ||= m.album || ''; author ||= m.author || ''; coverBlob ||= m.coverBlob || null;
      if (m.chapters.length > 1) for (const c of m.chapters) chapters.push({ title: c.title, start: start + c.start });
      else chapters.push({ title: names[i], start });
      start += dur;
    }
  } catch (e) {
    for (const p of parts) await S.removeAudio(p.id);
    throw e;
  }
  busy('Reading chapters…', 1);
  if (!old) { book.title = album || commonTitle(names) || names[0]; book.author = author; }
  if (coverBlob && !book.cover) book.cover = await shrinkCover(coverBlob);
  Object.assign(book, { parts, chapters, size: total });
  if (text) await attachText(book, text);
  book.duration = start;
  book.pos = Math.min(book.pos || 0, start);
  await S.put('books', book);
  return id;
}
function durationOf(blob) {
  return new Promise(ok => {
    const a = new Audio(), u = URL.createObjectURL(blob);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { URL.revokeObjectURL(u); ok(isFinite(a.duration) ? a.duration : 0); };
    a.onerror = () => { URL.revokeObjectURL(u); ok(0); };
    a.src = u;
  });
}
async function shrinkCover(blob) {
  try {
    const bmp = await createImageBitmap(blob), w = 480, h = Math.round(bmp.height * w / bmp.width);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  } catch { return null; }
}

function audioType(bookExt, file) {
  const ext = bookExt || (file.name || '').split('.').pop().toLowerCase();
  if (/^(m4b|m4a|mp4|aac)$/.test(ext) || /m4b|mp4|aac/.test(file.type)) return 'audio/mp4';
  if (ext === 'mp3' || /mpeg/.test(file.type)) return 'audio/mpeg';
  return file.type || 'audio/mp4';
}

/* ---------------- book structure ---------------- */
function chapterIndex(book, t) {
  const c = book.chapters; let i = 0;
  while (i + 1 < c.length && c[i + 1].start <= t + 0.01) i++;
  return i;
}
const chapterAt = (book, t) => book.chapters?.[chapterIndex(book, t)];
const chapterEnd = (book, i) => book.chapters[i + 1]?.start ?? book.chapters[i].end ?? book.duration;

// A book made of several files: where on the whole-book timeline each one sits.
function partAt(book, t) {
  const p = book.parts; let i = 0;
  if (!p) return 0;
  while (i + 1 < p.length && p[i + 1].start <= t) i++;
  return i;
}
const partStart = () => cur?.book.parts?.[cur.part].start || 0;
const pos = () => cur ? partStart() + (pendingSeek ?? audio.currentTime) : 0;   // position in the whole book
function setPart(i, local = 0) {
  cur.part = i;
  audio.src = cur.urls[i]; audio.load();
  audio.defaultPlaybackRate = audio.playbackRate = cur.book.rate || 1;       // load() resets the speed
  pendingSeek = local > 0.05 ? local : null;
}

function idxAt(t) {
  const p = cur.passages; let lo = 0, hi = p.length - 1, ans = 0;
  if (!p.length) return -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (p[m].t <= t + 0.08) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function buildPages(ps) {
  const pages = []; let pg = null, n = 0;
  ps.forEach((p, i) => {
    const w = words(p.text);
    const chStart = pg && ps[i - 1].ch !== p.ch;
    const full = n + w > 230 && n > 0;
    const orphanHead = p.kind === 'heading' && n > 160;
    if (!pg || chStart || full || orphanHead) { pg = { start: i, end: i }; pages.push(pg); n = 0; }
    pg.end = i + 1; n += w; p.page = pages.length - 1;
  });
  return pages;
}

/* ---------------- open / close ---------------- */
async function openBook(id, autoplay = false) {
  if (cur?.book.id === id) { showPlayer(); if (autoplay && audio.paused) play(); return; }
  const book = await S.get('books', id);
  const files = await Promise.all((book.parts ? book.parts.map(p => p.id) : [id]).map(x => S.getAudio(x)));
  if (files.some(f => !f)) { toast('The audio for this book is missing. Add it again.', 3500); return; }
  closeBook();
  const passages = book.hasText ? (await S.get('texts', id))?.passages || [] : [];
  // Safari decides if it can play a blob from its MIME type; .m4b files often arrive untyped or as audio/x-m4b.
  // slice() relabels without copying the data.
  const urls = files.map((f, i) => URL.createObjectURL(f.slice(0, f.size, audioType(book.parts ? book.parts[i].ext : book.ext, f))));
  cur = { book, passages, pages: buildPages(passages), urls, part: 0 };
  notes = (await S.notesOf(id)).sort((a, b) => a.t - b.t);
  nowIdx = shownPage = chIdx = -1; following = true;
  const at = Math.min(book.pos || 0, Math.max(0, (book.duration || 1) - 1)), pi = partAt(book, at);
  setPart(pi, at - (book.parts?.[pi].start || 0));
  // iPhones may not load anything before the first tap on play: don't wait for ever
  await new Promise(ok => { audio.onloadedmetadata = ok; audio.onerror = ok; setTimeout(ok, 3000); });
  audio.onerror = () => toast(`Can't play this file on this phone (error ${audio.error?.code ?? '?'})`, 5000);
  if (!book.parts && !book.duration && isFinite(audio.duration)) book.duration = audio.duration;
  applyPendingSeek();
  book.last = Date.now(); S.put('books', book);
  await applyTheme(book);
  setupPlayerUI();
  showPlayer();
  if (autoplay) play();
}
function closeBook() {
  if (!cur) return;
  savePos(true); audio.pause(); audio.removeAttribute('src'); audio.load();
  cur.urls.forEach(u => URL.revokeObjectURL(u)); cur = null; pendingSeek = null;
}

/* ---------------- screens + back button ---------------- */
function showPlayer() {
  $('#library').hidden = true; const p = $('#player'); p.hidden = false;
  p.classList.remove('enter'); void p.offsetWidth; p.classList.add('enter');
  if (history.state?.player !== true) history.pushState({ player: true }, '');
  updateMini(); onTime(true);
}
function showLibrary() {
  sheetClose?.(true);
  $('#player').hidden = true; const l = $('#library'); l.hidden = false;
  l.classList.remove('enter'); void l.offsetWidth; l.classList.add('enter');
  renderLibrary();
}
$('#backBtn').onclick = () => history.state?.player ? history.back() : showLibrary();
addEventListener('popstate', () => { if (sheetClose) { sheetClose(); if (!$('#player').hidden) history.pushState({ player: true }, ''); return; } if (!$('#player').hidden) showLibrary(); });

/* ---------------- player UI ---------------- */
function setupPlayerUI() {
  const b = cur.book;
  $('#plBook').textContent = b.title;
  const hasText = cur.passages.length > 0;
  $('#pageWrap').hidden = $('#pageBar').hidden = !hasText;
  $('#noText').hidden = hasText;
  $('#bigCover').src = b.cover || 'icons/icon-512.png';
  $('#chapterList').innerHTML = b.chapters.map((c, i) => `
    <li data-ch="${i}"><span class="n">${i + 1}</span><span class="t">${esc(c.title)}</span><span class="d">${clock(chapterEnd(b, i) - c.start)}</span></li>`).join('');
  $('#speedBtn').textContent = `${b.rate || 1}×`;
  renderNotes();
  selectTab('pages');
  setMediaSession();
}
function selectTab(name) {
  document.querySelectorAll('.tabs [data-tab]').forEach(t => t.setAttribute('aria-selected', t.dataset.tab === name));
  for (const n of ['pages', 'chapters', 'notes']) $(`#tab-${n}`).hidden = n !== name;
  if (name === 'chapters') $('#chapterList li.now')?.scrollIntoView({ block: 'center' });
}
document.querySelector('.tabs').onclick = e => { const t = e.target.closest('[data-tab]'); if (t) selectTab(t.dataset.tab); };
$('#chapterList').onclick = e => { const li = e.target.closest('[data-ch]'); if (li) { following = true; seek(cur.book.chapters[+li.dataset.ch].start + 0.01); if (cur.passages.length) selectTab('pages'); play(); } };

function onTime(force = false) {
  if (!cur) return;
  const b = cur.book, t = pos();
  const ci = chapterIndex(b, t);
  if (ci !== chIdx || force) {
    chIdx = ci;
    $('#plChapter').textContent = b.chapters[ci]?.title || '';
    document.querySelectorAll('#chapterList li').forEach((li, i) => li.classList.toggle('now', i === ci));
    setMediaSession();
    updateMini();
  }
  if (!scrubbing) {
    const s = b.chapters[ci]?.start || 0, e = chapterEnd(b, ci), len = Math.max(1, e - s);
    $('#scrub').value = ((t - s) / len) * 1000; setP($('#scrub'), (t - s) / len);
    $('#tNow').textContent = clock(t - s);
    $('#tLeft').textContent = '-' + clock((e - t) / audio.playbackRate);
  }
  $('#tMid').textContent = `${b.chapters.length > 1 ? `Ch ${ci + 1}/${b.chapters.length} · ` : ''}${left((b.duration - t) / audio.playbackRate)} left`;
  if (cur.passages.length) {
    const i = idxAt(t);
    if (i !== nowIdx || force) {
      nowIdx = i;
      const pg = cur.passages[i].page;
      if (following && pg !== shownPage) showPage(pg, pg > shownPage ? 'l' : 'r');
      else markNow();
    }
  }
  if (Date.now() - lastSave > 5000) savePos();
  if ('setPositionState' in (navigator.mediaSession || {}) && b.duration) {
    try { navigator.mediaSession.setPositionState({ duration: b.duration, position: Math.min(t, b.duration), playbackRate: audio.playbackRate }); } catch {}
  }
}
audio.ontimeupdate = () => onTime();
audio.onplay = audio.onpause = () => {
  const u = audio.paused ? '#i-play' : '#i-pause';
  $('#playBtn use').setAttribute('href', u); $('#playBtn').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
  updateMini();
  if (navigator.mediaSession) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  if (audio.paused) savePos(true);
};
audio.onended = () => {
  const n = cur?.book.parts?.length || 0;
  if (cur && cur.part + 1 < n) { setPart(cur.part + 1); play(); onTime(true); return; }   // on to the next file
  savePos(true);
};

function savePos(now = false) {
  if (!cur) return;
  lastSave = Date.now();
  cur.book.pos = pos(); cur.book.last = Date.now();
  S.put('books', cur.book);
}
addEventListener('visibilitychange', () => { if (document.hidden) savePos(true); });
addEventListener('pagehide', () => savePos(true));

async function play() {
  try { await audio.play(); applyPendingSeek(); }
  catch (e) { console.warn(e); if (e.name !== 'AbortError') toast(`Can't play: ${e.name}${e.message ? ' – ' + e.message : ''}`, 5000); }
}
// A seek before the audio has loaded is lost on iPhones: keep it and apply it once the audio can take it.
let pendingSeek = null;
function applyPendingSeek() {
  if (pendingSeek == null || audio.readyState < 1) return;
  try { const t = pendingSeek; audio.currentTime = t; pendingSeek = null; onTime(true); } catch {}
}
audio.addEventListener('loadedmetadata', applyPendingSeek);
audio.addEventListener('canplay', applyPendingSeek);
function toggle() { audio.paused ? play() : audio.pause(); }
function seek(t) {   // t is a time in the whole book
  if (!cur) return;
  const b = cur.book, to = Math.max(0, Math.min(t, (b.duration || audio.duration || 0) - 0.2));
  const pi = partAt(b, to), local = to - (b.parts?.[pi].start || 0);
  if (pi !== cur.part) { const was = !audio.paused; setPart(pi, local); if (was) play(); onTime(true); return; }
  if (audio.readyState < 1) pendingSeek = local;
  else { pendingSeek = null; audio.currentTime = local; }
  onTime();
}
function jumpChapter(d) {
  const b = cur.book, ci = chapterIndex(b, pos());
  // "previous" restarts the chapter first if we're more than 3 s into it
  const target = d < 0 && pos() - b.chapters[ci].start > 3 ? ci : ci + d;
  if (target < 0 || target >= b.chapters.length) return;
  following = true; seek(b.chapters[target].start + 0.01);
}
$('#playBtn').onclick = toggle;
$('#back15').onclick = () => { following = true; seek(pos() - BACK); };
$('#fwd30').onclick = () => { following = true; seek(pos() + FWD); };
$('#prevCh').onclick = () => jumpChapter(-1);
$('#nextCh').onclick = () => jumpChapter(1);

const scrub = $('#scrub');
scrub.oninput = () => {
  scrubbing = true;
  const b = cur.book, s = b.chapters[chIdx].start, e = chapterEnd(b, chIdx), t = s + (scrub.value / 1000) * (e - s);
  setP(scrub, scrub.value / 1000);
  $('#tNow').textContent = clock(t - s); $('#tLeft').textContent = '-' + clock((e - t) / audio.playbackRate);
};
scrub.onchange = () => {
  const b = cur.book, s = b.chapters[chIdx].start, e = chapterEnd(b, chIdx);
  scrubbing = false; following = true; seek(s + (scrub.value / 1000) * (e - s));
};

/* ---------------- pages ---------------- */
function showPage(n, dir) {
  if (!cur.pages.length) return;
  n = Math.max(0, Math.min(cur.pages.length - 1, n));
  const pg = cur.pages[n], ps = cur.passages, el = $('#page');
  const noted = new Set(notes.map(x => x.pi));
  let html = '', open = false;
  for (let i = pg.start; i < pg.end; i++) {
    const p = ps[i], cls = noted.has(i) ? ' noted' : '';
    if (p.kind === 'heading') { if (open) { html += '</p>'; open = false; } html += `<h2 data-i="${i}" class="${cls}">${esc(p.text)}</h2>`; continue; }
    if (!open || (p.gap || 0) >= 0.6) {
      if (open) html += '</p>';
      html += `<p class="${(p.gap || 0) >= 1.5 && i > pg.start && ps[i - 1].kind !== 'heading' ? 'scene' : ''}">`; open = true;
    }
    html += `<span data-i="${i}" class="${cls}">${esc(p.text)}</span> `;
  }
  if (open) html += '</p>';
  if (pg.end >= ps.length || ps[pg.end]?.ch !== ps[pg.end - 1].ch) html += `<p class="chap-end">· End of chapter ·</p>`;
  el.innerHTML = html;
  el.scrollTop = 0;
  if (dir) { el.classList.remove('slide-l', 'slide-r'); void el.offsetWidth; el.classList.add(`slide-${dir}`); }
  shownPage = n;
  $('#pageNum').textContent = `Page ${n + 1} of ${cur.pages.length}`;
  $('#pagePrev').disabled = n === 0; $('#pageNext').disabled = n === cur.pages.length - 1;
  markNow(true);
}
function markNow(instant = false) {
  const el = $('#page');
  let nowEl = null;
  el.querySelectorAll('[data-i]').forEach(s => {
    const i = +s.dataset.i;
    s.classList.toggle('past', i < nowIdx); s.classList.toggle('now', i === nowIdx);
    if (i === nowIdx) nowEl = s;
  });
  const onNowPage = cur.passages[nowIdx]?.page === shownPage;
  if (onNowPage && !following) setFollowing(true);
  $('#followBtn').hidden = following || onNowPage;
  if (nowEl && following && Date.now() - lastTouch > 4000) {
    const top = nowEl.offsetTop, h = el.clientHeight;
    if (top < el.scrollTop + 30 || top + nowEl.offsetHeight > el.scrollTop + h * 0.72)
      el.scrollTo({ top: Math.max(0, top - h * 0.3), behavior: instant ? 'auto' : 'smooth' });
  }
}
function setFollowing(v) { following = v; $('#followBtn').hidden = v; }
function browseTo(n, dir) {
  if (n < 0 || n >= cur.pages.length || n === shownPage) return;
  following = cur.passages[nowIdx]?.page === n;
  showPage(n, dir);
  $('#followBtn').hidden = following;
}
$('#followBtn').onclick = () => { setFollowing(true); const pg = cur.passages[nowIdx].page; showPage(pg, pg > shownPage ? 'l' : 'r'); };
$('#pagePrev').onclick = () => browseTo(shownPage - 1, 'r');
$('#pageNext').onclick = () => browseTo(shownPage + 1, 'l');
$('#pageNum').onclick = () => {
  const N = cur.pages.length;
  const { el, close } = sheet(`<div class="jump"><h3>Go to page</h3>
    <div class="big"><span></span> <small>of ${N}</small></div>
    <input type="range" min="1" max="${N}" value="${shownPage + 1}" aria-label="Page">
    <p class="sub"></p><div class="quote"></div>
    <div class="row"><button class="pill" data-a="cancel">Cancel</button><button class="pill primary" data-a="go">Go</button></div></div>`);
  const r = el.querySelector('input');
  const show = () => {
    const n = +r.value - 1, p = cur.passages[cur.pages[n].start];
    setP(r, (n) / Math.max(1, N - 1));
    el.querySelector('.big span').textContent = n + 1;
    el.querySelector('.sub').textContent = `${cur.book.chapters[p.ch]?.title || ''} · ${clock(p.t)}`;
    el.querySelector('.quote').textContent = p.text;
  };
  r.oninput = show; show();
  el.onclick = e => { const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return; if (a === 'go') browseTo(+r.value - 1, +r.value - 1 > shownPage ? 'l' : 'r'); close(); };
};

// tap a sentence → jump there
let swiped = false;
$('#page').addEventListener('click', e => {
  if (swiped) return;
  const s = e.target.closest('[data-i]'); if (!s) return;
  const p = cur.passages[+s.dataset.i];
  setFollowing(true); lastTouch = 0; seek(p.t); play();
});
// swipe left/right between pages
(() => {
  const wrap = $('#pageWrap'), page = $('#page');
  let x0 = 0, y0 = 0, dx = 0, mode = null;
  wrap.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = 0; mode = null; swiped = false; lastTouch = Date.now(); }, { passive: true });
  wrap.addEventListener('touchmove', e => {
    const t = e.touches[0], ddx = t.clientX - x0, ddy = t.clientY - y0;
    if (!mode && Math.hypot(ddx, ddy) > 10) mode = Math.abs(ddx) > Math.abs(ddy) * 1.2 ? 'x' : 'y';
    if (mode !== 'x') return;
    dx = ddx; swiped = true;
    page.style.transition = 'none';
    page.style.transform = `translateX(${dx * 0.6}px)`; page.style.opacity = 1 - Math.min(0.5, Math.abs(dx) / 600);
  }, { passive: true });
  wrap.addEventListener('touchend', () => {
    lastTouch = Date.now();
    page.style.transition = 'transform .25s, opacity .25s'; page.style.transform = ''; page.style.opacity = '';
    if (mode === 'x' && Math.abs(dx) > 60) browseTo(shownPage + (dx < 0 ? 1 : -1), dx < 0 ? 'l' : 'r');
    setTimeout(() => { swiped = false; page.style.transition = ''; }, 50);
  });
  page.addEventListener('scroll', () => { if (Date.now() - lastTouch < 1500) lastTouch = Date.now(); }, { passive: true });
})();

/* ---------------- speed ---------------- */
$('#speedBtn').onclick = () => {
  const r = audio.playbackRate;
  const { el, close } = sheet(`<h3>Speed</h3><p class="sub">The voice keeps its natural pitch.</p>
    <div class="speeds">${SPEEDS.map(s => `<button class="pill ${s === r ? 'on' : ''}" data-s="${s}">${s}×</button>`).join('')}</div>`);
  el.onclick = e => {
    const s = e.target.closest('[data-s]'); if (!s) return;
    const v = +s.dataset.s; audio.playbackRate = v; cur.book.rate = v; S.put('books', cur.book);
    $('#speedBtn').textContent = `${v}×`; onTime(); close();
  };
};

/* ---------------- notes ---------------- */
function here() {
  const t = pos(), i = cur.passages.length ? idxAt(t) : -1, ci = chapterIndex(cur.book, t);
  return { t, pi: i, ch: ci, chapter: cur.book.chapters[ci]?.title || '', page: i >= 0 ? cur.passages[i].page + 1 : null, quote: i >= 0 ? cur.passages[i].text : '' };
}
const where = n => `${n.chapter}${n.page ? ` · p. ${n.page}` : ''}`;
const noteTime = (book, n) => clock(n.t - (book.chapters[n.ch]?.start || 0));   // time inside its chapter, like the player shows

function textNoteSheet(existing) {
  const wasPlaying = !audio.paused && !existing; audio.pause();
  const h = existing || here();
  const { el, close } = sheet(`
    <h3>${existing ? 'Edit note' : 'Note'} <span style="color:var(--ink-3);font-weight:500;font-size:14px">at ${noteTime(cur.book, h)}</span></h3>
    ${h.quote ? `<div class="quote">${esc(h.quote)}</div>` : `<p class="sub">${esc(h.chapter)}</p>`}
    <textarea placeholder="What did this make you think?">${esc(existing?.text || '')}</textarea>
    <div class="row"><button class="pill" data-a="cancel">Cancel</button><button class="pill primary" data-a="save">Save</button></div>`,
    { onClose: () => { if (wasPlaying) play(); } });
  const ta = el.querySelector('textarea');
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 320);
  el.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'save') {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      const n = existing ? { ...existing, text, edited: Date.now() } : { id: uid(), book: cur.book.id, kind: 'text', ...h, text, created: Date.now() };
      await S.put('notes', n); await reloadNotes(); toast(existing ? 'Note updated' : 'Note saved');
    }
    close();
  };
}
$('#noteBtn').onclick = () => textNoteSheet();

$('#voiceBtn').onclick = async () => {
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { toast('Allow the microphone to record voice notes', 3500); return; }
  const wasPlaying = !audio.paused; audio.pause();
  const h = here();
  const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find(t => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : {}), chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const ctx = new AudioContext(), an = ctx.createAnalyser(); an.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Uint8Array(an.fftSize);
  let keep = false, raf, t0 = Date.now();
  const { el, close } = sheet(`
    <div class="rec">
      <div class="dot"><svg><use href="#i-mic"/></svg></div>
      <div class="clock">0:00</div>
      <div class="level"><i></i></div>
      ${h.quote ? `<div class="quote" style="align-self:stretch">${esc(h.quote)}</div>` : `<p class="sub">${esc(h.chapter)} · ${noteTime(cur.book, h)}</p>`}
    </div>
    <div class="row"><button class="pill" data-a="cancel">Discard</button><button class="pill primary" data-a="save">Save note</button></div>`,
    { sticky: true, onClose: () => { if (rec.state !== 'inactive') rec.stop(); } });
  const tick = () => {
    an.getByteTimeDomainData(buf);
    let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    el.querySelector('.level i').style.width = `${Math.min(100, peak / 0.9)}%`;
    el.querySelector('.clock').textContent = clock((Date.now() - t0) / 1000);
    raf = requestAnimationFrame(tick);
  };
  tick();
  rec.onstop = async () => {
    cancelAnimationFrame(raf); stream.getTracks().forEach(t => t.stop()); ctx.close();
    if (keep && chunks.length) {
      const blob = new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' });
      const { dur, peaks } = await analyse(blob, (Date.now() - t0) / 1000);
      await S.put('notes', { id: uid(), book: cur.book.id, kind: 'voice', ...h, blob, dur, peaks, created: Date.now() });
      await reloadNotes(); toast('Voice note saved');
    }
    if (wasPlaying) play();
  };
  rec.start(250);
  el.onclick = e => { const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return; keep = a === 'save'; close(); };
};
async function analyse(blob, fallback) {
  try {
    const ctx = new OfflineAudioContext(1, 1, 44100);
    const ab = await ctx.decodeAudioData(await blob.arrayBuffer()), d = ab.getChannelData(0), N = 36, step = Math.floor(d.length / N);
    const peaks = Array.from({ length: N }, (_, k) => { let m = 0; for (let i = k * step; i < (k + 1) * step; i += 16) m = Math.max(m, Math.abs(d[i])); return m; });
    const mx = Math.max(...peaks, 0.01);
    return { dur: ab.duration, peaks: peaks.map(p => +(p / mx).toFixed(2)) };
  } catch { return { dur: fallback, peaks: null }; }
}

async function reloadNotes() {
  notes = (await S.notesOf(cur.book.id)).sort((a, b) => a.t - b.t);
  renderNotes();
  if (shownPage >= 0) showPage(shownPage);
}
function renderNotes() {
  $('#noteCount').textContent = notes.length || '';
  $('#notesSummary').textContent = notes.length ? `${notes.length} note${notes.length > 1 ? 's' : ''} in this book` : '';
  $('#exportBtn').hidden = !notes.length;
  $('#noteList').innerHTML = notes.length ? notes.map(n => `
    <li data-note="${n.id}">
      <div class="note-top">
        <span class="when">${noteTime(cur.book, n)}</span><span class="where">${esc(where(n))}</span>
        ${n.kind === 'text' ? `<button class="icon-btn" data-edit aria-label="Edit"><svg><use href="#i-pen"/></svg></button>` : ''}
        <button class="icon-btn" data-del aria-label="Delete"><svg><use href="#i-trash"/></svg></button>
      </div>
      ${n.quote ? `<div class="quote">${esc(n.quote)}</div>` : ''}
      ${n.kind === 'text' ? `<div class="note-text">${esc(n.text)}</div>` : `
        <div class="voice"><button class="icon-btn" data-voice aria-label="Play voice note"><svg><use href="#i-play"/></svg></button>
          <div class="wave">${(n.peaks || Array.from({ length: 36 }, (_, i) => 0.3 + 0.5 * Math.abs(Math.sin(i * 1.7)))).map(p => `<i style="height:${Math.max(10, p * 100)}%"></i>`).join('')}</div>
          <span>${clock(n.dur)}</span></div>`}
    </li>`).join('') : `<li class="notes-empty" style="cursor:default">No notes yet.<br>While you listen, tap <b>Note</b> to write<br>or <b>Voice</b> to record a thought.<br>It's pinned to that moment.</li>`;
}
const voicePlayer = new Audio();
let voiceBtn = null;
voicePlayer.onended = voicePlayer.onpause = () => { voiceBtn?.querySelector('use').setAttribute('href', '#i-play'); voiceBtn?.parentElement.querySelector('.wave').classList.remove('playing'); voiceBtn = null; };
$('#noteList').onclick = async e => {
  const li = e.target.closest('[data-note]'); if (!li) return;
  const n = notes.find(x => x.id === li.dataset.note);
  if (e.target.closest('[data-del]')) {
    if (await confirmSheet('Delete this note?', 'This can’t be undone.', 'Delete')) { await S.del('notes', n.id); await reloadNotes(); toast('Note deleted'); }
    return;
  }
  if (e.target.closest('[data-edit]')) { textNoteSheet(n); return; }
  const vb = e.target.closest('[data-voice]');
  if (vb) {
    if (voiceBtn === vb) { voicePlayer.pause(); return; }
    voicePlayer.pause(); audio.pause();
    URL.revokeObjectURL(voicePlayer.src); voicePlayer.src = URL.createObjectURL(n.blob);
    voiceBtn = vb; vb.querySelector('use').setAttribute('href', '#i-pause'); vb.parentElement.querySelector('.wave').classList.add('playing');
    voicePlayer.play();
    return;
  }
  // tap the card → go back to that moment
  const t = n.pi >= 0 && cur.passages[n.pi] ? cur.passages[n.pi].t : n.t - 5;
  setFollowing(true); seek(t); selectTab('pages'); play();
};

/* ---------------- export ---------------- */
const safe = s => s.replace(/[\\/:*?"<>|]+/g, '-').trim();
async function buildExport(book, list) {
  const ext = t => /ogg/.test(t) ? 'ogg' : /mp4|aac/.test(t) ? 'm4a' : 'weba';
  const files = [], lines = [];
  lines.push(`# Notes: ${book.title}`, '');
  if (book.author) lines.push(book.author);
  lines.push(`Exported ${new Date().toLocaleString()}`, `${list.length} notes`, '');
  list.forEach((n, k) => {
    lines.push(`## ${k + 1}. ${n.chapter} · ${noteTime(book, n)}${n.page ? ` · page ${n.page}` : ''}`, '');
    if (n.quote) lines.push(`> ${n.quote}`, '');
    if (n.kind === 'text') lines.push(n.text, '');
    else {
      const name = `${String(k + 1).padStart(2, '0')} voice note at ${stamp(n.t)}.${ext(n.blob.type)}`;
      files.push(new File([n.blob], name, { type: n.blob.type.split(';')[0] || 'audio/webm' }));
      lines.push(`Voice note (${clock(n.dur)}): ${name}`, '');
    }
  });
  const md = new File([lines.join('\n')], `${safe(book.title)} - notes.txt`, { type: 'text/plain' });
  return [md, ...files];
}
async function exportNotes() {
  if (!notes.length) { toast('No notes to export yet'); return; }
  const files = await buildExport(cur.book, notes);
  const canShare = navigator.canShare?.({ files });
  const { el, close } = sheet(`<h3>Export notes</h3>
    <p class="sub">${notes.length} notes as a text file${files.length > 1 ? `,<br>plus ${files.length - 1} voice recording${files.length > 2 ? 's' : ''}` : ''}.</p>
    <div class="menu">
      ${canShare ? `<button data-a="share"><svg><use href="#i-share"/></svg>Share… (Drive, WhatsApp, email)</button>` : ''}
      <button data-a="zip"><svg><use href="#i-book"/></svg>Save to Downloads as .zip</button>
      <button data-a="text"><svg><use href="#i-pen"/></svg>Share just the text</button>
    </div>`);
  el.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    close();
    try {
      if (a === 'share') await navigator.share({ files, title: `Notes: ${cur.book.title}` });
      else if (a === 'text') {
        const text = await files[0].text();
        if (navigator.share) await navigator.share({ title: `Notes: ${cur.book.title}`, text });
        else { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
      } else {
        const z = await zip(files.map(f => ({ name: f.name, blob: f })));
        const a2 = document.createElement('a'); a2.href = URL.createObjectURL(z); a2.download = `${safe(cur.book.title)} - notes.zip`;
        document.body.append(a2); a2.click(); a2.remove(); setTimeout(() => URL.revokeObjectURL(a2.href), 10000);
        toast('Saved to Downloads');
      }
    } catch (err) { if (err.name !== 'AbortError') { console.error(err); toast('Export failed, try the .zip'); } }
  };
}
$('#exportBtn').onclick = exportNotes;

/* ---------------- menu ---------------- */
$('#menuBtn').onclick = () => {
  const b = cur.book;
  const { el, close } = sheet(`<h3>${esc(b.title)}</h3><p class="sub">${esc(b.author || '')}${b.author ? '<br>' : ''}${left(b.duration)} · ${b.chapters.length} chapters${cur.passages.length ? ` · ${cur.pages.length} pages` : ''}</p>
    <div class="menu">
      <button data-a="export"><svg><use href="#i-share"/></svg>Export notes</button>
      <button data-a="rename"><svg><use href="#i-pen"/></svg>Rename</button>
      ${b.hasText ? '' : `<button data-a="text"><svg><use href="#i-book"/></svg>Add read-along text (.json)</button>`}
      <button data-a="remove" class="danger"><svg><use href="#i-trash"/></svg>Remove from this phone</button>
    </div>`);
  el.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    close();
    if (a === 'export') exportNotes();
    if (a === 'text') pick();
    if (a === 'rename') {
      const r = sheet(`<h3>Rename</h3><textarea rows="2" style="min-height:0">${esc(b.title)}</textarea>
        <div class="row"><button class="pill" data-a="cancel">Cancel</button><button class="pill primary" data-a="save">Save</button></div>`);
      const ta = r.el.querySelector('textarea'); setTimeout(() => ta.focus(), 320);
      r.el.onclick = ev => {
        const x = ev.target.closest('[data-a]')?.dataset.a; if (!x) return;
        const v = ta.value.replace(/\s+/g, ' ').trim();
        if (x === 'save' && v) { b.title = v; S.put('books', b); $('#plBook').textContent = v; setMediaSession(); }
        r.close();
      };
    }
    if (a === 'remove') {
      const n = notes.length;
      const ok = await confirmSheet(`Remove “${b.title}”?`,
        `The audio is deleted from the app${n ? `,<br>and so are its <b>${n} note${n > 1 ? 's' : ''}</b>.<br>Export them first if you want to keep them.` : '.'}<br>The file you copied to the phone stays where it is.`, 'Remove');
      if (!ok) return;
      const id = b.id; closeBook();
      for (const x of b.parts ? b.parts.map(p => p.id) : [id]) await S.removeAudio(x);
      await S.del('texts', id).catch(() => {}); await S.del('books', id);
      for (const x of await S.notesOf(id)) await S.del('notes', x.id);
      history.state?.player ? history.back() : showLibrary();
      toast('Book removed');
    }
  };
};

/* ---------------- lock screen / headphones ---------------- */
function setMediaSession() {
  if (!('mediaSession' in navigator) || !cur) return;
  const b = cur.book, c = chapterAt(b, pos());
  navigator.mediaSession.metadata = new MediaMetadata({
    title: c?.title || b.title, artist: b.author || '', album: b.title,
    artwork: b.cover ? [{ src: b.cover, sizes: '480x720', type: 'image/jpeg' }] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession, h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  h('play', play); h('pause', () => audio.pause());
  h('seekbackward', d => seek(pos() - (d.seekOffset || BACK)));
  h('seekforward', d => seek(pos() + (d.seekOffset || FWD)));
  h('previoustrack', () => jumpChapter(-1)); h('nexttrack', () => jumpChapter(1));
  h('seekto', d => seek(d.seekTime));
}

/* ---------------- start ---------------- */
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
history.replaceState({ player: false }, '');
renderLibrary();
window.__shelf = { importFiles, S }; // for testing
