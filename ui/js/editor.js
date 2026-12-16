// Rich-text editor in an isolated iframe (designMode), used by compose and event windows.
// The iframe keeps styles of quoted/forwarded HTML mails away from the window's own UI.
import { h } from './util.js';
import { icon } from './icons.js';
import { modal, field, showMenuAt, showSheetMenu } from './dialogs.js';
import { isMobile } from './api.js';
import { registerEditor } from './undo.js';
import { installNativeImageMenu } from './imagemenu.js';

installNativeImageMenu();

const COLORS = ['#000000', '#7f7f7f', '#c00000', '#ff0000', '#ffc000', '#00b050', '#0070c0', '#002060', '#7030a0'];
const COLOR_NAMES = [['#000000', 'Schwarz'], ['#7f7f7f', 'Grau'], ['#c00000', 'Dunkelrot'], ['#ff0000', 'Rot'], ['#ffc000', 'Orange'], ['#00b050', 'Grün'], ['#0070c0', 'Blau'], ['#002060', 'Dunkelblau'], ['#7030a0', 'Lila']];
// html needs a height so the body's min-height fills the editor: clicks
// anywhere in an empty editor land in the text and it is never 0 px tall.
// Phone: the same 11pt mail text, shown larger (zoom keeps the sent formatting).
const MOBILE_CSS = 'html{zoom:1.14}body{margin:12px 14px;min-height:calc(100% - 24px)}'
  // reply/forward: the quote (from the first rule on) collapsed until asked for; the body class is never sent
  + 'body.lt-qc hr,body.lt-qc hr~*{display:none!important}';
const BASE_CSS = 'html{height:100%}body{font-family:"Segoe UI",Calibri,system-ui,Arial,sans-serif;font-size:11pt;line-height:1.45;color:#1f2328;margin:14px 20px;max-width:820px;word-wrap:break-word;min-height:calc(100% - 28px);box-sizing:border-box}p{margin:0}img{max-width:100%}blockquote{margin:0 0 0 .8ex;border-left:2px solid #b5c4df;padding-left:1ex}a[href]{color:#0563c1;text-decoration:underline}';

function splitHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script,base,meta,link,iframe,object,embed,title').forEach((n) => n.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
    }
  }
  const styles = [...doc.querySelectorAll('style')].map((s) => s.outerHTML).join('');
  doc.querySelectorAll('style').forEach((s) => s.remove());
  return { styles, body: doc.body ? doc.body.innerHTML : '' };
}

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
// Text the writer turned back from a link into plain text: never linked again.
// The marker stays in the HTML (a plain <span>), so a reopened draft keeps it.
const NOLINK = 'data-lt-nolink';

/**
 * Turns bare web addresses in the text into links (text inside <a> stays as is).
 * `sel`: the editor's selection; an address the caret is in or right behind
 * (still being typed or edited) stays text, and the caret keeps its place.
 * Returns whether anything was linked.
 */
function linkify(root, sel = null) {
  const d = root.ownerDocument;
  const walker = d.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest(`a,style,script,[${NOLINK}]`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/https?:\/\/|www\./i.test(n.data)) nodes.push(n);
  const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  let changed = false;
  for (const node of nodes) {
    // A selection over more than the caret: leave the text it touches alone.
    if (range && !range.collapsed && range.intersectsNode(node)) continue;
    const caret = range && range.collapsed && range.startContainer === node ? range.startOffset : -1;
    const text = node.data;
    const frag = d.createDocumentFragment();
    let last = 0, caretAt = null;
    const put = (n, from) => {
      frag.append(n);
      if (caret >= from && caret <= from + n.data.length && n.nodeType === 3 && !caretAt) caretAt = [n, caret - from];
    };
    for (const m of text.matchAll(URL_RE)) {
      // Trailing punctuation usually ends the sentence, not the address.
      const url = m[0].replace(/[.,;:!?)\]}'»“”]+$/, '');
      if (!url || /^www\.$/i.test(url)) continue;
      if (caret >= m.index && caret <= m.index + url.length) continue;
      put(d.createTextNode(text.slice(last, m.index)), last);
      const a = d.createElement('a');
      a.href = /^www\./i.test(url) ? 'https://' + url : url;
      a.textContent = url;
      frag.append(a);
      last = m.index + url.length;
    }
    if (!last) continue;
    put(d.createTextNode(text.slice(last)), last);
    node.replaceWith(frag);
    changed = true;
    if (caretAt) {
      const r = d.createRange();
      r.setStart(caretAt[0], caretAt[1]); r.collapse(true);
      sel.removeAllRanges(); sel.addRange(r);
    }
  }
  return changed;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/**
 * WebKit hands out pasted images as blob: URLs, which only live as long as the
 * document. Replace them with data URLs so the HTML can be stored and sent.
 */
async function embedBlobImages(doc) {
  const imgs = [...doc.querySelectorAll('img')].filter((i) => /^blob:/i.test(i.getAttribute('src') || ''));
  await Promise.all(imgs.map(async (img) => {
    try {
      // Polled: WebKit delivers no load events from the sandboxed frame.
      for (let i = 0; !img.complete && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      if (!img.naturalWidth) return;
      const c = doc.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      img.setAttribute('src', c.toDataURL('image/png'));
    } catch (e) { console.warn('Bild konnte nicht übernommen werden', e); }
  }));
}

/**
 * Pictures in the text can be resized and moved. WebKit (macOS, Linux)
 * delivers no events from the sandboxed editor frame, so each picture gets an
 * invisible click area in the outer window, kept on top of it:
 * a click shows a frame with a corner handle (drag, aspect ratio kept), quick
 * sizes and "Entfernen"; dragging the picture moves it to the text position
 * under the pointer. Nothing of this ends up in the mail's HTML.
 */
function bindImageResize(frame, doc, changed) {
  let img = null;
  const layer = h('div.img-layer', { dataset: { testid: 'img-layer' } });
  const box = h('div.img-resize', { dataset: { testid: 'img-resize' } });
  const handle = h('div.img-resize-handle', { dataset: { testid: 'img-resize-handle' } });
  const label = h('span.img-resize-size');
  const del = h('button', { type: 'button', title: 'Bild entfernen (Entf)', dataset: { testid: 'img-remove' } }, 'Entfernen');
  del.addEventListener('mousedown', (e) => e.preventDefault());
  del.addEventListener('click', () => removeImg());
  const sizes = h('div.img-resize-bar',
    ...[['25 %', 0.25], ['50 %', 0.5], ['100 %', 1]].map(([l, f]) => {
      const b = h('button', { type: 'button', dataset: { testid: 'img-size-' + Math.round(f * 100) } }, l);
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => setWidth(Math.round((img.naturalWidth || img.width) * f)));
      return b;
    }), label, del);
  box.append(handle, sizes);
  const caret = h('div.img-drop-caret');
  const spots = new Map(); // <img> → click area

  const frameRect = () => frame.getBoundingClientRect();
  const place = () => {
    if (!img || !img.isConnected) { hide(); return; }
    const f = frameRect();
    const r = img.getBoundingClientRect();
    Object.assign(box.style, { left: f.left + r.left + 'px', top: f.top + r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    label.textContent = `${Math.round(r.width)} × ${Math.round(r.height)}`;
  };
  function show(el) {
    img = el;
    if (!box.isConnected) document.body.appendChild(box);
    place();
  }
  function hide() { img = null; box.remove(); }
  function setWidth(w) {
    if (!img) return;
    const max = doc.body.clientWidth || w;
    w = Math.max(16, Math.min(Math.round(w), Math.max(max, 16)));
    // Width attribute for mail programs that ignore CSS, height follows.
    img.setAttribute('width', String(w));
    img.removeAttribute('height');
    img.style.width = w + 'px';
    img.style.height = 'auto';
    changed();
    sync();
  }
  function removeImg() {
    if (!img) return;
    const parent = img.parentNode;
    img.remove();
    dropIfEmpty(parent);
    hide();
    changed();
    sync();
  }
  const dropIfEmpty = (el) => {
    if (el && el !== doc.body && /^(P|DIV|SPAN|A)$/.test(el.nodeName) && !el.textContent.trim() && !el.querySelector('img,br+*,table')) el.remove();
  };

  // ---- click areas over the pictures
  function sync() {
    if (!frame.isConnected || frame.contentDocument !== doc) { stop(); return; }
    const f = frameRect();
    Object.assign(layer.style, { left: f.left + 'px', top: f.top + 'px', width: f.width + 'px', height: f.height + 'px' });
    const imgs = [...doc.images];
    for (const [i, el] of spots) if (!i.isConnected || !imgs.includes(i)) { el.remove(); spots.delete(i); }
    for (const i of imgs) {
      let el = spots.get(i);
      if (!el) {
        el = h('div.img-spot', { title: 'Klicken: Größe ändern · Ziehen: an eine andere Stelle verschieben', dataset: { testid: 'img-spot' } });
        bindSpot(el, i);
        spots.set(i, el);
        layer.appendChild(el);
      }
      const r = i.getBoundingClientRect();
      Object.assign(el.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    }
    if (imgs.length && !layer.isConnected) document.body.appendChild(layer);
    if (!imgs.length) layer.remove();
    if (img) place();
  }
  // No scroll events from the frame either: positions are checked per frame.
  let raf = 0, lastKey = '';
  const tick = () => {
    raf = 0;
    if (!frame.isConnected || frame.contentDocument !== doc) { stop(); return; }
    if (doc.images.length) {
      const f = frameRect();
      const se = doc.scrollingElement || doc.documentElement;
      const key = `${f.left},${f.top},${f.width},${f.height},${se.scrollTop},${se.scrollLeft},${se.scrollHeight},${doc.images.length}`;
      if (key !== lastKey) { lastKey = key; sync(); }
    } else if (spots.size || layer.isConnected) sync();
    raf = requestAnimationFrame(tick);
  };
  const stop = () => { if (raf) cancelAnimationFrame(raf); raf = 0; layer.remove(); box.remove(); caret.remove(); };
  raf = requestAnimationFrame(tick);
  new MutationObserver(() => { lastKey = ''; }).observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });

  /** Text position under a point of the outer window (null outside the text). */
  function rangeAt(x, y) {
    const f = frameRect();
    const fx = x - f.left, fy = y - f.top;
    if (fx < 0 || fy < 0 || fx > f.width || fy > f.height) return null;
    if (doc.caretRangeFromPoint) return doc.caretRangeFromPoint(fx, fy);
    const p = doc.caretPositionFromPoint && doc.caretPositionFromPoint(fx, fy);
    if (!p) return null;
    const r = doc.createRange();
    r.setStart(p.offsetNode, p.offset);
    r.collapse(true);
    return r;
  }

  function bindSpot(el, picture) {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      show(picture);
      el.setPointerCapture(e.pointerId);
      const x0 = e.clientX, y0 = e.clientY;
      let dragging = false, ghost = null, target = null;
      const move = (m) => {
        if (!dragging) {
          if (Math.abs(m.clientX - x0) < 5 && Math.abs(m.clientY - y0) < 5) return;
          dragging = true;
          hide();
          const r = picture.getBoundingClientRect();
          const scale = Math.min(1, 160 / Math.max(r.width, 1));
          ghost = h('img.img-drag-ghost', { src: picture.src, style: { width: r.width * scale + 'px' } });
          document.body.append(ghost, caret);
        }
        Object.assign(ghost.style, { left: m.clientX + 8 + 'px', top: m.clientY + 8 + 'px' });
        target = rangeAt(m.clientX, m.clientY);
        const rr = target && (target.getClientRects()[0] || target.getBoundingClientRect());
        if (rr && (rr.height || rr.top)) {
          const f = frameRect();
          Object.assign(caret.style, { display: 'block', left: f.left + rr.left + 'px', top: f.top + rr.top + 'px', height: Math.max(rr.height, 16) + 'px' });
        } else caret.style.display = 'none';
      };
      const up = (u) => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        if (!dragging) return;
        ghost.remove(); caret.remove();
        const r = u.type === 'pointerup' ? rangeAt(u.clientX, u.clientY) || target : null;
        if (!r || picture.contains(r.startContainer)) { sync(); return; }
        const parent = picture.parentNode;
        picture.remove();
        r.insertNode(picture);
        if (parent !== picture.parentNode) dropIfEmpty(parent);
        changed();
        sync();
        show(picture);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.addEventListener('dblclick', () => show(picture));
  }

  doc.addEventListener('mousedown', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('img') : null;
    if (t) show(t); else hide();
  });
  doc.addEventListener('keydown', () => hide());
  window.addEventListener('resize', () => { lastKey = ''; });
  // Focus going into the editor frame (a click into the text) ends the resize mode.
  window.addEventListener('blur', () => hide());
  window.addEventListener('keydown', (e) => {
    if (img && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); removeImg(); }
    else if (img && e.key === 'Escape') hide();
  });
  handle.addEventListener('pointerdown', (e) => {
    if (!img) return;
    e.preventDefault();
    // Captured: the drag keeps working when the pointer crosses the editor frame.
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX, startW = img.getBoundingClientRect().width;
    const move = (m) => setWidth(startW + m.clientX - startX);
    const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('mousedown', (e) => e.preventDefault());
  // Clicks in the outer window (toolbar excepted) end the resize mode.
  document.addEventListener('mousedown', (e) => { if (img && !box.contains(e.target) && !e.target.closest('.img-spot')) hide(); });
}

// ---- undo history
// The editor keeps its own undo steps (keys: undo.js): WebKitGTK binds no keys
// to its native undo, and lumps everything typed and deleted since the caret
// last moved into one step. Here a step ends after a pause, when typing turns
// into deleting (or back), and around toolbar actions, links, pictures and
// pasting.
const UNDO_PAUSE_MS = 1000;
const UNDO_GROUP_MS = 4000;
const UNDO_MAX = 100;

/** Child-index path from `root` to `node` (null when outside). */
function nodePath(root, node) {
  const path = [];
  for (let n = node; n !== root; n = n.parentNode) {
    if (!n || !n.parentNode) return null;
    path.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
  }
  return path;
}
function nodeAt(root, path) {
  let n = root;
  for (const i of path) { n = n && n.childNodes[i]; if (!n) return null; }
  return n;
}
const maxOffset = (n) => (n.nodeType === 3 ? n.data.length : n.childNodes.length);

function createHistory(doc, onRestore) {
  const body = doc.body;
  const saveSel = () => {
    const sel = doc.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    const a = nodePath(body, r.startContainer), b = nodePath(body, r.endContainer);
    return a && b ? { a, ao: r.startOffset, b, bo: r.endOffset } : null;
  };
  const snap = () => ({ html: body.innerHTML, len: body.textContent.length, sel: saveSel() });
  const stack = [snap()];
  let idx = 0, last = 0, start = 0, dir = 0, isolate = false;

  const restoreSel = (...cands) => {
    for (const c of cands) {
      if (!c) continue;
      const a = nodeAt(body, c.a), b = nodeAt(body, c.b);
      if (!a || !b) continue;
      try {
        const r = doc.createRange();
        r.setStart(a, Math.min(c.ao, maxOffset(a)));
        r.setEnd(b, Math.min(c.bo, maxOffset(b)));
        const sel = doc.getSelection();
        sel.removeAllRanges(); sel.addRange(r);
        return;
      } catch { /* try the next */ }
    }
    const r = doc.createRange();
    r.selectNodeContents(body); r.collapse(false);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
  };
  const go = (to, selFirst) => {
    const leaving = stack[idx];
    idx = to;
    body.innerHTML = stack[idx].html;
    // Undo: the caret goes where the undone change was; redo: where the step ended.
    if (selFirst) restoreSel(leaving.sel, stack[idx].sel); else restoreSel(stack[idx].sel);
    last = 0;
    onRestore();
  };
  return {
    /** Called after every change of the text (MutationObserver). */
    record() {
      const cur = snap();
      const top = stack[idx];
      if (cur.html === top.html) { top.sel = cur.sel; return; }
      const now = Date.now();
      // Direction by text length: the HTML shrinks when a typed letter turns &nbsp; into a space.
      const d = Math.sign(cur.len - top.len);
      const merge = !isolate && idx > 0 && last && now - last < UNDO_PAUSE_MS && now - start < UNDO_GROUP_MS && (d === dir || !d || !dir);
      if (merge) {
        stack[idx] = cur;
        if (d) dir = d;
      } else {
        stack.length = idx + 1;
        stack.push(cur);
        if (stack.length > UNDO_MAX) stack.shift();
        idx = stack.length - 1;
        start = now; dir = d;
      }
      // A separate step (toolbar action, link, picture, paste): the next change starts a new one too.
      last = isolate ? 0 : now;
      isolate = false;
    },
    /** The next change becomes a step of its own. */
    checkpoint() { isolate = true; last = 0; },
    /** Folds a change made by the editor itself (links made while typing) into the current step. */
    amend() { const cur = snap(); stack[idx] = cur; },
    undo() { if (idx > 0) go(idx - 1, true); },
    redo() { if (idx < stack.length - 1) go(idx + 1, false); },
  };
}

/** Local paths when `text` consists only of file:// addresses (one per line
 *  or separated by blanks), else []. */
export function fileUriPaths(text) {
  const parts = String(text || '').split(/[\r\n]+|\s+(?=file:)/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  if (!parts.length || !parts.every((x) => /^file:\/\/[^\s]+$/i.test(x))) return [];
  return parts.map((u) => {
    let p = u.replace(/^file:\/\/(localhost)?/i, '');
    try { p = decodeURIComponent(p); } catch { /* keep as is */ }
    // Windows: file:///C:/… → C:/…
    if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
    return p;
  });
}

/** Removes text that a paste inserted when it is nothing but file addresses;
 *  returns their paths. */
function takePastedFileUris(records) {
  const out = [];
  for (const r of records) {
    if (r.type === 'characterData') {
      const now = r.target.data, old = r.oldValue || '';
      if (now.length <= old.length) continue;
      let a = 0;
      while (a < old.length && old[a] === now[a]) a++;
      let b = 0;
      while (b < old.length - a && old[old.length - 1 - b] === now[now.length - 1 - b]) b++;
      const inserted = now.slice(a, now.length - b);
      const paths = inserted.length > 7 ? fileUriPaths(inserted) : [];
      if (paths.length) { r.target.data = old; out.push(...paths); }
    } else if (r.type === 'childList') {
      for (const n of r.addedNodes) {
        if (!n.isConnected) continue;
        const text = n.nodeType === 3 ? n.data : n.nodeType === 1 && !n.querySelector('img,table') ? n.textContent : '';
        const paths = text && text.length > 7 ? fileUriPaths(text) : [];
        if (paths.length) { n.remove(); out.push(...paths); }
      }
    }
  }
  return out;
}

export function createEditor({ html = '', onInput, minHeight = 200, lead = [], onDropFiles, onPasteFiles, onPastePaths, placeholder = '' } = {}) {
  // Phone: grey hint text while the visible text is empty.
  const phCss = isMobile && placeholder ? `body.lt-empty::before{content:${JSON.stringify(placeholder)};position:absolute;color:#9aa1ab;pointer-events:none}` : '';
  const frame = h('iframe.editor-frame', { sandbox: 'allow-same-origin', title: 'Nachrichtentext', style: { minHeight: minHeight + 'px' } });
  let doc = null;
  let history = null;
  let autoLinkHook = null;
  let pending = html;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  frame.addEventListener('load', () => {
      doc = frame.contentDocument;
      doc.designMode = 'on';
      try { doc.execCommand('styleWithCSS', false, true); doc.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* ignore */ }
      // Changes are watched with a MutationObserver, not input events: WebKit
      // (WebKitGTK on Linux) dispatches no events at all from a frame sandboxed
      // without allow-scripts, so typing and pasting would go unnoticed.
      const d = doc;
      // Phone: "Nachricht schreiben…" while the visible text is empty (the class is never sent).
      const syncEmpty = () => {
        if (!isMobile || !d.body) return;
        let txt = '';
        for (const n of d.body.childNodes) { if (n.nodeName === 'HR' && d.body.classList.contains('lt-qc')) break; txt += n.textContent || ''; if (n.querySelector && n.querySelector('img')) txt += 'x'; }
        d.body.classList.toggle('lt-empty', !txt.trim());
      };
      syncEmpty();
      new MutationObserver(syncEmpty).observe(d.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
      // Restoring a step is no new change: its records are dropped.
      const hist = createHistory(d, () => { observer.takeRecords(); onInput && onInput(); updateState(); });
      history = hist;
      const observer = new MutationObserver((records) => {
        if (d !== doc) return;
        // WebKitGTK fires no paste event here: pasted file addresses are
        // recognised in the inserted text, removed and attached as files.
        if (onPastePaths) {
          const paths = takePastedFileUris(records);
          if (paths.length) onPastePaths(paths);
        }
        onInput && onInput();
        // A native paste (e.g. an image in WebKit) may bring blob: images.
        if (d.querySelector('img[src^="blob:" i]')) embedBlobImages(d).catch(console.warn);
        hist.record();
        scheduleLinkify();
      });
      // Web addresses become links while writing, once the caret has left them
      // (checked again shortly after each change, and while the caret moves).
      let linkTimer = 0;
      const autoLink = (initial = false) => {
        linkTimer = 0;
        if (d !== doc) return;
        // Not a change of the writer's: no undo step of its own.
        if (linkify(d.body, d.getSelection())) { hist.amend(); if (!initial && onInput) onInput(); }
      };
      const scheduleLinkify = () => { if (!linkTimer) linkTimer = setTimeout(autoLink, 400); };
      autoLink(true);
      autoLinkHook = scheduleLinkify;
      observer.observe(d.documentElement, { subtree: true, childList: true, characterData: true, characterDataOldValue: true, attributes: true });
      if (onDropFiles) {
        // Files dropped onto the text become attachments (the drop lands in this frame, not the window).
        const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
        const isMailAtt = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('application/x-lt-attachment');
        doc.addEventListener('dragover', (e) => { if (hasFiles(e) || isMailAtt(e)) e.preventDefault(); });
        doc.addEventListener('drop', (e) => {
          // An attachment of a mail: handled by the window (compose.js).
          if (isMailAtt(e)) {
            e.preventDefault();
            window.document.dispatchEvent(new DragEvent('drop', { dataTransfer: e.dataTransfer, bubbles: true }));
            return;
          }
          if (!hasFiles(e) || !e.dataTransfer.files.length) return;
          e.preventDefault();
          window.document.body.classList.remove('dropping');
          onDropFiles([...e.dataTransfer.files]);
        });
      }
      bindImageResize(frame, doc, () => { hist.checkpoint(); onInput && onInput(); });
      doc.addEventListener('keyup', updateState);
      doc.addEventListener('mouseup', updateState);
      doc.addEventListener('paste', (e) => {
        const cd = e.clipboardData;
        // Copied files (not pictures) become attachments.
        const other = cd ? [...cd.files].filter((f) => !/^image\//.test(f.type)) : [];
        if (other.length && onPasteFiles) { e.preventDefault(); onPasteFiles(other); return; }
        // Only file:// addresses (files copied in the file manager): attach them.
        const uris = cd && !cd.files.length ? fileUriPaths(cd.getData('text/uri-list') || cd.getData('text/plain')) : [];
        if (uris.length && onPastePaths) { e.preventDefault(); onPastePaths(uris); return; }
        const raw = cd && cd.getData('text/html');
        const files = cd ? [...cd.files].filter((f) => /^image\//.test(f.type)) : [];
        if (!raw && !files.length) return;
        e.preventDefault();
        const target = doc;
        (async () => {
          let html = raw ? splitHtml(raw).body : '';
          // Image only (screenshot, copied picture): embed it as data URL.
          if (!html) html = (await Promise.all(files.map(fileToDataUrl))).map((u) => `<img src="${u}">`).join('');
          if (target !== doc) return;
          hist.checkpoint();
          doc.execCommand('insertHTML', false, html);
        })().catch(console.warn);
      });
      doc.addEventListener('keydown', (e) => {
        const k = e.key.toLowerCase();
        // Undo/redo with the editor's own steps (where the frame reports keys at all).
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'z' || (k === 'y' && !e.shiftKey))) {
          e.preventDefault();
          if (k === 'y' || e.shiftKey) hist.redo(); else hist.undo();
          return;
        }
        // forward window shortcuts (Ctrl+Enter send, Ctrl+S save, Esc)
        if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || k === 's')) {
          e.preventDefault();
          window.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, ctrlKey: true, bubbles: true }));
        }
      });
      resolveReady();
  });
  setContent(pending);
  registerEditor(frame, { undo: () => history && history.undo(), redo: () => history && history.redo() });

  function setContent(x) {
    const { styles, body } = splitHtml(x);
    frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta data-oc="1" http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cid: blob: https: http:; style-src 'unsafe-inline'"><style data-oc="1">${BASE_CSS}${isMobile ? MOBILE_CSS + phCss : ''}</style>${styles}</head><body>${body}</body></html>`;
  }

  const checkpoint = () => { if (history) history.checkpoint(); };
  const exec = (cmd, val = null) => { if (!doc) return; frame.contentWindow.focus(); checkpoint(); doc.execCommand(cmd, false, val); onInput && onInput(); updateState(); };
  const btn = (ic, title, fn, cmd) => {
    const b = h('button.ed-btn', { type: 'button', title, 'aria-label': title, html: icon(ic, 18), dataset: { cmd: cmd || '' } });
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    return b;
  };
  const FONTS = ['Segoe UI', 'Calibri', 'Arial', 'Verdana', 'Georgia', 'Times New Roman', 'Consolas'];
  /** Font size in pt on the selection. execCommand knows only the seven HTML
   *  sizes (none of them 12 or 13pt): it marks the selection with size 7, and
   *  that mark becomes the size in pt, with inner sizes in it removed. */
  const setFontSize = (pt) => {
    if (!doc) return;
    frame.contentWindow.focus(); checkpoint();
    doc.execCommand('fontSize', false, '7');
    const marked = [...doc.querySelectorAll('font[size="7"], [style*="font-size"]')]
      .filter((el) => el.tagName === 'FONT' ? el.getAttribute('size') === '7' : /xxx-large|-webkit-xxx-large/.test(el.style.fontSize));
    for (const el of marked) {
      if (el.tagName === 'FONT') el.removeAttribute('size');
      el.style.fontSize = pt + 'pt';
      for (const inner of el.querySelectorAll('[style*="font-size"]')) {
        inner.style.removeProperty('font-size');
        if (!inner.getAttribute('style')) inner.removeAttribute('style');
      }
      for (const inner of el.querySelectorAll('font[size]')) inner.removeAttribute('size');
    }
    onInput && onInput(); updateState();
  };
  const SIZES = [8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 36];
  const size = h('select.ed-select', { title: 'Schriftgrad', 'aria-label': 'Schriftgrad', dataset: { testid: 'ed-size' } },
    ...SIZES.map((pt) => h('option', { value: String(pt), selected: pt === 11 }, String(pt))));
  size.addEventListener('change', () => setFontSize(Number(size.value)));
  const colorBtn = btn('textColor', 'Schriftfarbe', () => {
    const pal = h('div.ed-colors');
    for (const c of COLORS) {
      const sw = h('button.ed-color', { type: 'button', style: { background: c }, title: c });
      sw.addEventListener('mousedown', (e) => e.preventDefault());
      sw.addEventListener('click', () => { exec('foreColor', c); pal.remove(); });
      pal.appendChild(sw);
    }
    const r = colorBtn.getBoundingClientRect();
    Object.assign(pal.style, { left: r.left + 'px', top: r.bottom + 4 + 'px' });
    document.body.appendChild(pal);
    setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!pal.contains(e.target)) { pal.remove(); document.removeEventListener('mousedown', off); } }), 0);
  });
  const moreBtn = btn('more', 'Weitere Formatierungen', () => {
    showMenuAt(moreBtn, [
      { label: 'Schriftart', submenu: () => FONTS.map((f) => ({ label: f, onClick: () => exec('fontName', f) })) },
      { label: 'Zitat', icon: 'quote', onClick: () => exec('formatBlock', 'blockquote') },
      { label: 'Normaler Text', onClick: () => exec('formatBlock', 'p') },
      { label: 'Horizontale Linie', onClick: () => exec('insertHorizontalRule') },
      { label: 'Link entfernen', icon: 'link', onClick: removeLink },
    ]);
  });
  /** Link around the selection: <a> it lies in, else null. */
  const linkAt = (range) => {
    const n = range && range.commonAncestorContainer;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el && el.closest ? el.closest('a[href]') : null;
  };
  /** "www.x.de" → https://…, "a@b.de" → mailto:…; anything else non-http(s)/mailto is refused. */
  const normalizeUrl = (v) => {
    v = (v || '').trim();
    if (!v || /^(https?:\/\/|mailto:)?$/i.test(v)) return null;
    if (/^(https?:\/\/|mailto:)/i.test(v)) return v;
    if (/^[^\s/@:]+@[^\s/@]+\.[^\s/@]+$/.test(v)) return 'mailto:' + v;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^[^:/]+:\d/.test(v)) return null;
    return 'https://' + v.replace(/^\/+/, '');
  };
  /** The dialog for a link: its text and its address, edited apart. Resolves
   *  { text, url }, 'remove' (existing link only) or null. */
  function linkDialog({ text, url, existing }) {
    const textIn = h('input.input', { type: 'text', value: text, placeholder: 'Wie die Adresse', style: { width: '100%' }, dataset: { testid: 'link-text' } });
    const urlIn = h('input.input', { type: 'text', value: url, placeholder: 'https://…', style: { width: '100%' }, dataset: { testid: 'link-url' } });
    const p = modal({
      title: existing ? 'Link bearbeiten' : 'Link einfügen',
      body: h('div.link-dialog', field('Angezeigter Text', textIn), field('Adresse', urlIn)),
      buttons: [
        { label: 'OK', value: 'ok', primary: true },
        ...(existing ? [{ label: 'Link entfernen', value: 'remove', id: 'link-remove' }] : []),
        { label: 'Abbrechen', value: null, cancel: true },
      ],
      onBeforeClose: (v) => {
        if (v === 'remove') return 'remove';
        const u = normalizeUrl(urlIn.value);
        if (!u) { urlIn.focus(); urlIn.select(); return false; }
        return { text: textIn.value, url: u };
      },
    });
    // The address is what is asked for first (the text is mostly right already).
    urlIn.focus(); urlIn.select();
    return p.then((r) => (r == null ? null : r));
  }
  // Done on the DOM rather than with execCommand('createLink'), which WebKit
  // ignores in the sandboxed frame once the selection was lost to the dialog.
  async function editLink(target = null) {
    if (!doc) return;
    const d = doc;
    const sel = d.getSelection();
    const range = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    const existing = target || linkAt(range);
    const selText = range && !range.collapsed ? range.toString() : '';
    const res = await linkDialog(existing
      ? { text: existing.textContent, url: existing.getAttribute('href') || '', existing: true }
      : { text: selText, url: 'https://' });
    if (res == null || d !== doc || (existing && !existing.isConnected)) return;
    frame.contentWindow.focus();
    if (res === 'remove') { unlink([existing]); return; }
    const { url } = res;
    const shown = (s) => s.replace(/^mailto:/i, '');
    checkpoint();
    let a = existing;
    if (existing) {
      const oldHref = existing.getAttribute('href') || '';
      const oldText = existing.textContent;
      existing.setAttribute('href', url);
      // Changed text replaces the link's content; an address shown as its text follows the address.
      if (res.text !== oldText) existing.textContent = res.text || shown(url);
      else if (oldText === oldHref || oldText === shown(oldHref)) existing.textContent = shown(url);
    } else {
      const r = range || (() => { const x = d.createRange(); x.selectNodeContents(d.body); x.collapse(false); return x; })();
      a = d.createElement('a');
      a.setAttribute('href', url);
      if (r.collapsed || res.text !== selText) {
        a.textContent = res.text || shown(url);
        r.deleteContents();
      } else {
        // Links nested in the selection are replaced by the new one; formatting stays.
        const frag = r.extractContents();
        frag.querySelectorAll('a').forEach((x) => x.replaceWith(...x.childNodes));
        a.appendChild(frag);
      }
      r.insertNode(a);
    }
    // Text that is a link again may be linked automatically again.
    const shell = a.closest(`[${NOLINK}]`);
    if (shell) shell.removeAttribute(NOLINK);
    const after = d.createRange();
    after.setStartAfter(a); after.collapse(true);
    sel.removeAllRanges(); sel.addRange(after);
    onInput && onInput();
    updateState();
  }
  /** Links back to plain text. Text that looks like an address is marked, so
   *  it is not turned into a link again when typing or sending. */
  function unlink(links) {
    links = links.filter((a) => a && a.isConnected);
    if (!links.length || !doc) return;
    checkpoint();
    const d = doc;
    for (const a of links) {
      if (/https?:\/\/|www\./i.test(a.textContent)) {
        const span = d.createElement('span');
        span.setAttribute(NOLINK, '');
        span.append(...a.childNodes);
        a.replaceWith(span);
      } else a.replaceWith(...a.childNodes);
    }
    onInput && onInput();
  }
  /** Removes the link the caret is in, or all links the selection touches. */
  function removeLink() {
    const sel = doc && doc.getSelection();
    const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!r) return;
    const inside = linkAt(r);
    const links = inside ? [inside] : [...doc.querySelectorAll('a[href]')].filter((a) => r.intersectsNode(a));
    unlink(links);
  }
  // ---- link bar: while the caret is in a link, its address with
  // "Bearbeiten" and "Entfernen" below it. Polled: WebKit reports no selection
  // changes from the sandboxed frame. The same poll links an address once the
  // caret has left it.
  const barUrl = h('span.link-bar-url');
  const barBtn = (label, testid, fn) => {
    const b = h('button', { type: 'button', dataset: { testid } }, label);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => { const a = barLink; hideBar(); if (a && a.isConnected) fn(a); });
    return b;
  };
  const linkBar = h('div.link-bar', { dataset: { testid: 'link-bar' } },
    barUrl,
    barBtn('Bearbeiten', 'link-bar-edit', (a) => editLink(a)),
    barBtn('Entfernen', 'link-bar-remove', (a) => { frame.contentWindow.focus(); unlink([a]); }));
  linkBar.addEventListener('mousedown', (e) => e.preventDefault());
  let barLink = null, caretKey = null, wasConnected = false;
  const hideBar = () => { barLink = null; linkBar.remove(); };
  const pollLink = () => {
    if (!frame.isConnected) { if (wasConnected) { clearInterval(linkPoll); hideBar(); } return; }
    wasConnected = true;
    const d = doc;
    const sel = d && d.getSelection();
    const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    const key = r ? [r.startContainer, r.startOffset, r.endContainer, r.endOffset] : null;
    if (r && autoLinkHook && (!caretKey || key.some((x, i) => x !== caretKey[i]))) autoLinkHook();
    caretKey = key;
    const focused = document.activeElement === frame && !document.querySelector('.modal-overlay');
    const a = focused ? linkAt(r) : null;
    if (!a) { if (barLink) hideBar(); return; }
    barLink = a;
    const href = a.getAttribute('href') || '';
    barUrl.textContent = href.replace(/^mailto:/i, '');
    barUrl.title = href;
    if (!linkBar.isConnected) document.body.appendChild(linkBar);
    const f = frame.getBoundingClientRect();
    const rects = a.getClientRects();
    const lr = rects.length ? rects[rects.length - 1] : a.getBoundingClientRect();
    const w = linkBar.offsetWidth, hgt = linkBar.offsetHeight;
    let top = f.top + lr.bottom + 4;
    if (top + hgt > Math.min(f.bottom, window.innerHeight)) top = f.top + (rects.length ? rects[0] : lr).top - hgt - 4;
    const left = Math.max(4, Math.min(f.left + lr.left, window.innerWidth - w - 4));
    Object.assign(linkBar.style, { left: left + 'px', top: top + 'px' });
  };
  const linkPoll = setInterval(pollLink, 150);
  const sep = () => h('span.ed-sep');

  // Phone: a few 44pt buttons; the rest of the formatting lives in an "Aa" sheet.
  const formatSheet = () => showSheetMenu([
    { label: 'Unterstrichen', icon: 'underline', onClick: () => exec('underline') },
    { label: 'Nummerierung', icon: 'numbers', onClick: () => exec('insertOrderedList') },
    { label: 'Link einfügen', icon: 'link', onClick: () => editLink() },
    { label: 'Link entfernen', icon: 'link', onClick: removeLink },
    { label: 'Zitat', icon: 'quote', onClick: () => exec('formatBlock', 'blockquote') },
    { label: 'Schriftfarbe', icon: 'textColor', submenu: () => COLOR_NAMES.map(([c, n]) => ({ label: n, iconHtml: `<span class="ed-swatch" style="background:${c}"></span>`, onClick: () => exec('foreColor', c) })) },
    { label: 'Schriftgröße', icon: 'textColor', submenu: () => [[10, 'Klein'], [11, 'Normal'], [12, 'Mittel'], [14, 'Groß'], [18, 'Sehr groß']].map(([pt, l]) => ({ label: `${l} (${pt} pt)`, onClick: () => setFontSize(pt) })) },
    { separator: true },
    { label: 'Formatierung löschen', icon: 'clearFormat', onClick: () => exec('removeFormat') },
  ], { title: 'Formatierung' });
  const toolbar = isMobile ? h('div.ed-toolbar.m-ed-toolbar',
    ...lead,
    btn('bold', 'Fett', () => exec('bold'), 'bold'),
    btn('italic', 'Kursiv', () => exec('italic'), 'italic'),
    btn('bullets', 'Aufzählung', () => exec('insertUnorderedList')),
    (() => { const b = h('button.ed-btn.ed-aa', { type: 'button', title: 'Weitere Formatierung', 'aria-label': 'Weitere Formatierung', dataset: { testid: 'ed-format' } }, 'Aa'); b.addEventListener('mousedown', (e) => e.preventDefault()); b.addEventListener('click', formatSheet); return b; })(),
  ) : h('div.ed-toolbar',
    ...lead, lead.length ? sep() : null,
    btn('bold', 'Fett (Strg+B)', () => exec('bold'), 'bold'),
    btn('italic', 'Kursiv (Strg+I)', () => exec('italic'), 'italic'),
    btn('underline', 'Unterstrichen (Strg+U)', () => exec('underline'), 'underline'),
    colorBtn, size, sep(),
    btn('bullets', 'Aufzählungszeichen', () => exec('insertUnorderedList')),
    btn('numbers', 'Nummerierung', () => exec('insertOrderedList')),
    btn('outdent', 'Einzug verkleinern', () => exec('outdent')),
    btn('indent', 'Einzug vergrößern', () => exec('indent')), sep(),
    btn('link', 'Link einfügen/bearbeiten', () => editLink()),
    btn('clearFormat', 'Formatierung löschen', () => exec('removeFormat')),
    moreBtn,
  );

  function updateState() {
    if (!doc) return;
    for (const cmd of ['bold', 'italic', 'underline']) {
      const b = toolbar.querySelector(`[data-cmd="${cmd}"]`);
      try { b.classList.toggle('on', doc.queryCommandState(cmd)); } catch { /* ignore */ }
    }
    // The size select shows the size at the caret (in pt, when it is one of the list).
    const sel = doc.getSelection();
    const n = sel && sel.rangeCount ? sel.anchorNode : null;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    if (el && !isMobile) {
      const pt = Math.round(parseFloat(frame.contentWindow.getComputedStyle(el).fontSize) * 0.75 * 2) / 2;
      if (SIZES.includes(pt)) size.value = String(pt);
    }
  }

  return {
    toolbar,
    area: frame,
    ready,
    getHtml: () => {
      if (!doc) return pending || '';
      // Links are made on read, not while typing: rewriting text under the caret would move it.
      const body = doc.body.cloneNode(true);
      linkify(body);
      const styles = [...doc.head.querySelectorAll('style:not([data-oc])')].map((s) => s.outerHTML).join('');
      return styles ? `<html><head>${styles}</head><body>${body.innerHTML}</body></html>` : body.innerHTML;
    },
    getText: () => (doc ? doc.body.innerText : ''),
    /** The editable document (null until loaded). */
    doc: () => doc,
    /** Notifies listeners after programmatic changes (a step of its own for undo). */
    changed: () => { checkpoint(); onInput && onInput(); },
    undo: () => history && history.undo(),
    redo: () => history && history.redo(),
    setHtml: async (x) => { pending = x; doc = null; history = null; const p = new Promise((r) => frame.addEventListener('load', r, { once: true })); setContent(x); await p; },
    focus: async () => {
      await ready;
      frame.contentWindow.focus();
      const r = doc.createRange();
      r.setStart(doc.body, 0); r.collapse(true);
      const s = doc.getSelection(); s.removeAllRanges(); s.addRange(r);
    },
  };
}
