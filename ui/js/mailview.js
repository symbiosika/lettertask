// Renders a MessageDetail (reading pane and message window share this).
import { h, esc, fmtDateTime, fmtDateLong, fmtDate, fmtTime, fmtAddress, displayName, initials, avatarColor, fmtSize, load, store, sameDay, addDays, recurrenceText } from './util.js';
import { icon } from './icons.js';
import { pillHtml, visibleCats, hiddenCats, isHiddenCategory } from './categories.js';
import { recurrenceOf, recurrenceBadgeHtml, recurrenceMenuItems, recurrenceCategory, isRecurrenceCategory } from './recurrence.js';
import { call, openUrl, openWindow, suppressNativeMenu, isTauri, isMobile, invokeNative } from './api.js';
import { bindContactCards, addrAttrs } from './contactcard.js';
import { showMenu, showMenuAt, reportError, toast, busyClick } from './dialogs.js';
import { openTagPicker } from './tagpicker.js';
import { isIcs, canImportIcs, importIcsAttachment } from './icsimport.js';
import { fmtSnoozeTarget } from './snooze.js';
import { showImageMenu, installNativeImageMenu } from './imagemenu.js';

// Mail HTML is untrusted. It is parsed with DOMParser (inert: no scripts, no
// loads), cleaned, and rendered in a sandboxed iframe without allow-scripts and
// with its own CSP. Remote resources stay blocked unless the user allows them.

/** Attributes that make the browser fetch a resource (links excluded). */
const FETCH_ATTRS = ['src', 'srcset', 'poster', 'background', 'data', 'lowsrc', 'dynsrc', 'imagesrcset'];
/** Elements whose href / xlink:href loads a resource instead of being a link. */
const HREF_LOADERS = new Set(['link', 'image', 'use', 'feimage', 'script', 'tref']);
const ABS_URL = /(^|[\s,])\s*([a-z][a-z0-9+.-]*:)?\/\//i;
const LOCAL_URL = /^\s*(data:|cid:|about:|#|$)/i;

function parseMail(html) {
  return new DOMParser().parseFromString(String(html || ''), 'text/html');
}

function remoteUrl(v) { return !LOCAL_URL.test(v) && ABS_URL.test(v); }

/** True if CSS text can load something from outside (url(), @import, image-set strings). */
function remoteCss(css) {
  if (!css) return false;
  if (/@import/i.test(css)) return true;
  if (/["']\s*(https?:)?\/\//i.test(css)) return true;
  const re = /url\(\s*(["']?)([^"')]*)/gi;
  let m;
  while ((m = re.exec(css))) {
    if (!/^\s*(data:|cid:|#)/i.test(m[2])) return true;
  }
  return false;
}

function hasRemoteIn(doc) {
  for (const s of doc.querySelectorAll('style')) if (remoteCss(s.textContent)) return true;
  for (const el of doc.querySelectorAll('*')) {
    for (const a of el.attributes) {
      const name = a.name.toLowerCase();
      if (FETCH_ATTRS.includes(name) && remoteUrl(a.value)) return true;
      if ((name === 'href' || name === 'xlink:href') && HREF_LOADERS.has(el.localName.toLowerCase()) && remoteUrl(a.value)) return true;
      if (name === 'style' && remoteCss(a.value)) return true;
    }
  }
  return false;
}

export function hasRemoteContent(html) { return hasRemoteIn(parseMail(html)); }

/** CSS length in an absolute unit (px, pt, in, cm, mm, pc) as pixels, else null. */
const UNIT_PX = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };
function cssPx(v) {
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(px|pt|pc|in|cm|mm)?$/i.exec(String(v || '').trim());
  return m ? Math.round(parseFloat(m[1]) * UNIT_PX[(m[2] || 'px').toLowerCase()]) : null;
}

/**
 * A fixed inline `height` beats the `height:auto` below, so an image shrunk by
 * `max-width:100%` would be squeezed horizontally. Move absolute sizes (Outlook
 * writes inches or points) into the width/height attributes: they still give the
 * size and aspect ratio, but `height:auto` can now scale the image proportionally.
 */
function keepAspect(im) {
  const sh = cssPx(im.style.height);
  if (!sh) return;
  const w = cssPx(im.style.width) || cssPx(im.getAttribute('width'));
  if (!w) return;
  im.setAttribute('width', w);
  im.setAttribute('height', sh);
  im.style.removeProperty('width');
  im.style.removeProperty('height');
}

/**
 * Safety net after layout, for heights keepAspect cannot see (mail <style>
 * rules, !important, width in %): measures every picture at its intended size
 * (no max-width) and pins that ratio, so `max-width:100%` shrinks it evenly
 * instead of squeezing it. Pictures that fit are left exactly as they were.
 */
export function fixImageAspect(doc) {
  const imgs = [...doc.querySelectorAll('img')].filter((im) => !im.dataset.ltAspect);
  if (!imgs.length) return;
  for (const im of imgs) im.style.setProperty('max-width', 'none', 'important');
  const sizes = imgs.map((im) => [im.offsetWidth, im.offsetHeight]);
  for (const im of imgs) im.style.removeProperty('max-width');
  imgs.forEach((im, i) => {
    const [w, h] = sizes[i];
    // Hidden pictures and spacers (1–2 px) keep the mail's own sizing.
    if (w < 3 || h < 3 || im.offsetWidth >= w) return;
    im.dataset.ltAspect = '1';
    im.style.setProperty('aspect-ratio', `${w} / ${h}`, 'important');
    im.style.setProperty('height', 'auto', 'important');
  });
}

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+[^\s<>"'.,;:!?)\]}]/gi;

/** Web address of a link; "www.…" without a scheme becomes https. */
export function webHref(href) {
  const v = String(href || '').trim();
  if (/^https?:\/\//i.test(v)) return v;
  if (/^www\.[^\s]+$/i.test(v)) return 'https://' + v;
  return null;
}

/** Plain-text URLs (and "www." addresses) become clickable links, as in Outlook. */
function linkify(doc) {
  const walker = doc.createTreeWalker(doc.body || doc.documentElement, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (URL_RE.test(n.data) && !n.parentElement.closest('a, style, title, textarea')) nodes.push(n);
    URL_RE.lastIndex = 0;
  }
  for (const n of nodes) {
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of n.data.matchAll(URL_RE)) {
      frag.append(n.data.slice(last, m.index));
      const a = doc.createElement('a');
      a.href = webHref(m[0]);
      a.textContent = m[0];
      frag.append(a);
      last = m.index + m[0].length;
    }
    frag.append(n.data.slice(last));
    n.replaceWith(frag);
  }
  // href="www.example.com" would be a relative link without a scheme.
  for (const a of doc.querySelectorAll('a[href]')) {
    const w = webHref(a.getAttribute('href'));
    if (w && w !== a.getAttribute('href').trim()) a.setAttribute('href', w);
  }
}

/** Builds the iframe srcdoc for a mail body. */
export function buildSrcdoc(bodyHtml, allowRemote) {
  const img = allowRemote ? "data: cid: https: http:" : "data: cid:";
  const remote = allowRemote ? ' https: http:' : '';
  const csp = `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'${remote}; font-src data:${remote}; media-src data:; form-action 'none'; base-uri 'none'`;
  const doc = parseMail(bodyHtml);
  // Nothing in a mail may run code, embed documents, redirect or change the CSP/base.
  doc.querySelectorAll('script,meta,base,iframe,frame,frameset,object,embed,applet,portal').forEach((n) => n.remove());
  doc.querySelectorAll(allowRemote ? 'link:not([rel~=stylesheet i])' : 'link').forEach((n) => n.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      // event handlers never run (sandbox), target="_self" etc. must not navigate the pane
      if (/^on/i.test(a.name) || a.name.toLowerCase() === 'target') el.removeAttribute(a.name);
    }
  }
  for (const im of doc.querySelectorAll('img')) keepAspect(im);
  linkify(doc);
  const head = doc.head;
  head.insertAdjacentHTML('afterbegin',
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<style>html{background:#fff${isMobile ? ';zoom:1.14' : ''}}body{font-family:"Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Arial,sans-serif;font-size:${isMobile ? 15 : 14}px;line-height:${isMobile ? 1.45 : 1.5};color:#1f2328;margin:4px 2px 24px;word-wrap:break-word;overflow-wrap:anywhere}` +
    `img{max-width:100%;height:auto}pre{white-space:pre-wrap;font-family:Consolas,"Cascadia Mono",monospace;font-size:13px}blockquote{margin:0 0 0 .8ex;border-left:2px solid #c9d3e3;padding-left:1.2ex;color:#57606a}a{color:#2f6fe4}` +
    `::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:#d0d4da;border-radius:5px;border:2px solid #fff}</style>`);
  return '<!doctype html>' + doc.documentElement.outerHTML;
}

/** Link target of a clicked element: <a>, <area> or SVG <a> (href / xlink:href). */
function linkOf(target) {
  const a = target && target.closest ? target.closest('a, area') : null;
  if (!a) return null;
  return { el: a, href: (a.getAttribute('href') || a.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '').trim() };
}

/** Mounts the body iframe and wires link interception. */
export function mountBody(host, bodyHtml, { allowRemote, mailboxId }) {
  host.innerHTML = '';
  // No allow-scripts, no allow-popups/forms/top-navigation: links open through
  // the click handler below (http(s) in the browser, mailto in compose). WebKitGTK
  // delivers no events from this frame, so there a click navigates the frame and
  // the app's navigation guard (src-tauri) hands the URL to the browser instead.
  const frame = h('iframe.mail-frame', { sandbox: 'allow-same-origin', title: 'Nachrichtentext', referrerpolicy: 'no-referrer' });
  frame.srcdoc = buildSrcdoc(bodyHtml, allowRemote);
  frame.addEventListener('load', () => {
    let doc;
    try { doc = frame.contentDocument; } catch { return; }
    if (!doc) return;
    // The frame's load waits for its pictures, so their sizes are known here.
    // Narrowing the pane later can shrink more pictures: check again then.
    fixImageAspect(doc);
    try { new ResizeObserver(() => fixImageAspect(doc)).observe(frame); } catch { /* no observer */ }
    doc.addEventListener('click', (e) => {
      const link = linkOf(e.target);
      if (!link) return;
      e.preventDefault();
      const { href } = link;
      if (/^mailto:/i.test(href)) {
        let to = href.slice(7).split('?')[0];
        try { to = decodeURIComponent(to); } catch { /* keep raw */ }
        openWindow('compose', { mailboxId, mode: 'new', to }).catch(reportError);
      } else if (webHref(href)) {
        openUrl(webHref(href)).catch(reportError);
      } else if (href.startsWith('#')) {
        const t = doc.getElementById(href.slice(1)) || doc.getElementsByName(href.slice(1))[0];
        if (t) t.scrollIntoView();
      }
    });
    // Own menu on pictures: the WebView's "Copy image" puts a data: picture
    // on the clipboard as its (base64) address text (WebKitGTK: see imagemenu.js).
    doc.addEventListener('contextmenu', (e) => {
      const img = e.target && e.target.closest ? e.target.closest('img') : null;
      if (!img || !img.currentSrc) return;
      e.preventDefault();
      const r = frame.getBoundingClientRect();
      showImageMenu(img, r.left + e.clientX, r.top + e.clientY);
    });
    suppressNativeMenu(doc);
    // Middle click / other buttons never follow a link.
    doc.addEventListener('auxclick', (e) => { if (linkOf(e.target)) e.preventDefault(); });
    // Forward keyboard shortcuts typed while the iframe has focus.
    doc.addEventListener('keydown', (e) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, bubbles: true }));
    });
  });
  host.appendChild(frame);
  return frame;
}

installNativeImageMenu();

// Hover card with copy buttons on every address in reading pane and list.
bindContactCards(document.body, { onMail: (a) => openWindow('compose', { mode: 'new', to: a.address }).catch(reportError) });

function trustedSenders() { return new Set(load('remoteImageSenders', [])); }
function setTrustedSender(addr, on) {
  const set = trustedSenders();
  if (on) set.add(addr); else set.delete(addr);
  store('remoteImageSenders', [...set]);
}

function addrList(list) {
  return (list || []).map((a) => `<span class="addr"${addrAttrs(a)}>${esc(displayName(a))}</span>`).join(', ');
}

function fileIcon(a) {
  if (/^image\//.test(a.contentType)) return 'image';
  return 'file';
}
function fileExt(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return m ? m[1].toUpperCase() : '';
}

/** "Montag, 2. November 2026 · 09:00 – 09:30" (all-day events: dates only). */
function inviteWhen(ev) {
  if (ev.isAllDay) {
    // All-day bounds are midnight UTC (Graph) – read the date, not the local time.
    const day = (iso) => { const d = new Date(iso); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
    const s = day(ev.start), last = addDays(day(ev.end), -1);
    return last > s ? `${fmtDateLong(s)} – ${fmtDateLong(last)} · ganztägig` : `${fmtDateLong(s)} · ganztägig`;
  }
  const s = new Date(ev.start), e = new Date(ev.end);
  const m = Math.round((e - s) / 60000);
  const dur = m < 60 ? `${m} Min.` : m % 60 ? `${Math.floor(m / 60)} Std. ${m % 60} Min.` : `${m / 60} Std.`;
  const range = sameDay(s, e) ? `${fmtDateLong(s)} · ${fmtTime(s)} – ${fmtTime(e)}` : `${fmtDateLong(s)} ${fmtTime(s)} – ${fmtDateLong(e)} ${fmtTime(e)}`;
  return `${range} (${dur})`;
}

/** "Montag, 2. November 2026 · 10:00 – 11:00" for the times of a meeting message. */
function inviteRange(start, end, allDay) {
  return inviteWhen({ start, end: end || start, isAllDay: allDay });
}

/** Date, series, place and organizer of a meeting request.
 *  inv: the times the mail itself carries (always there, also for moved or
 *  cancelled meetings); ev: the calendar event (may be unreadable). */
function renderInvite(host, ev, inv) {
  ev = ev || {};
  const row = (ic, html, testid) => h('div.inv-row', { dataset: testid ? { testid } : {}, html: icon(ic, 15) + `<span>${html}</span>` });
  host.innerHTML = '';
  const start = (inv && inv.start) || ev.start;
  const end = (inv && inv.end) || ev.end;
  const allDay = inv && inv.start ? inv.isAllDay : ev.isAllDay;
  if (inv && inv.proposedStart) {
    // Counter-proposal: the time asked for first, the meeting's time below.
    host.appendChild(row('clock', `<span class="dim">Vorgeschlagen:</span> <b>${esc(inviteRange(inv.proposedStart, inv.proposedEnd, allDay))}</b>`, 'invite-proposed'));
    const curStart = ev.start || start, curEnd = ev.start ? ev.end : end;
    if (curStart) host.appendChild(row('calendar', `<span class="dim">Bisher:</span> ${esc(inviteRange(curStart, curEnd, ev.start ? ev.isAllDay : allDay))}`, 'invite-current'));
  } else if (start) {
    let html = `<b>${esc(inviteRange(start, end, allDay))}</b>`;
    if (inv && inv.previousStart) {
      html += ` <s class="dim" data-testid="invite-previous">${esc(inviteRange(inv.previousStart, inv.previousEnd || inv.previousStart, allDay))}</s>`;
    }
    host.appendChild(row('clock', html, 'invite-when'));
  }
  ev = { ...ev, location: (inv && inv.location) || ev.location };
  if (inv && inv.previousLocation && inv.previousLocation !== ev.location) {
    host.appendChild(row('location', `${esc(ev.location || '(kein Ort)')} <s class="dim">${esc(inv.previousLocation)}</s>`, 'invite-location'));
    ev.location = '';
    ev._locDone = true;
  }
  renderInviteRest(host, ev, row);
}

function renderInviteRest(host, ev, row) {
  if (ev.recurrence) {
    const from = ev.recurrence.startDate ? ` <span class="dim">· ab ${esc(fmtDate(new Date(ev.recurrence.startDate + 'T00:00:00')))}</span>` : '';
    host.appendChild(row('recurrence', `<b>Serie:</b> ${esc(recurrenceText(ev.recurrence) || 'Serientermin')}${from}`, 'invite-series'));
  } else if (ev.type === 'occurrence' || ev.type === 'exception') {
    host.appendChild(row('recurrence', 'Einzeltermin einer Serie', 'invite-series'));
  }
  if (ev.location && !/^Microsoft Teams/i.test(ev.location)) host.appendChild(row('location', esc(ev.location), 'invite-location'));
  else if (ev._locDone) { /* shown above with the old place */ }
  else if (ev.isOnlineMeeting || /^Microsoft Teams/i.test(ev.location || '')) host.appendChild(row('teams', 'Microsoft Teams-Besprechung'));
  const people = (ev.attendees || []).filter((a) => a.type !== 'resource');
  if (ev.organizer) {
    const others = people.filter((a) => a.address !== ev.organizer.address).length;
    host.appendChild(row('people', `<span class="addr"${addrAttrs(ev.organizer)}>${esc(displayName(ev.organizer))}</span> <span class="dim">organisiert${others ? ` · ${others} Teilnehmer` : ''}</span>`));
  }
}

/** Attachments can be dragged out of the mail: in the app as real files
 *  (desktop, file manager, another app, a new mail), in the browser into a
 *  new mail of lettertask. */
function bindAttachmentDrag(el, msg, a) {
  if (isMobile) return;
  el.draggable = true;
  el.dataset.testid = 'rp-attachment';
  const ref = { mailboxId: msg.mailboxId, messageId: msg.id, attachmentId: a.id };
  let temp = null; // Promise<path> of the copy in the temp folder
  const fetchTemp = () => (temp ||= call('download_attachment', { ...ref, action: 'temp' }, { silent: true }).catch((e) => { temp = null; throw e; }));
  // The file is fetched on press, so it is there when the drag starts.
  if (isTauri) el.addEventListener('mousedown', (e) => { if (e.button === 0) fetchTemp().catch(() => {}); });
  el.addEventListener('dragstart', (e) => {
    if (isTauri) {
      // A native drag carries real files; the HTML one is cancelled.
      e.preventDefault();
      fetchTemp()
        .then((path) => path && invokeNative('drag_out', { paths: [path] }))
        .catch(reportError);
      return;
    }
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/x-lt-attachment', JSON.stringify({ ...ref, name: a.name, contentType: a.contentType, size: a.size }));
    e.dataTransfer.setData('text/plain', a.name);
  });
}

/** "Mit Vorbehalt zugesagt" for the meetingMessageType of an answer (Graph spells "Tenatively"). */
function responseText(type) {
  if (!type) return '';
  if (/^meetingAccepted/.test(type)) return 'Zugesagt';
  if (/^meetingTen?t?atively/i.test(type)) return 'Mit Vorbehalt';
  if (/^meetingDeclined/.test(type)) return 'Abgelehnt';
  return '';
}

const toLocalInput = (iso) => { const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

/** An attendee proposed another time for a meeting the user organizes:
 *  take the proposal (moves the meeting, attendees are informed), move it to
 *  a time of one's own, or decline by replying. Shows what else is in the
 *  calendar around the chosen time. */
function proposalPanel(msg, inv, bar, accountId, opts) {
  const slot = { start: inv.proposedStart, end: inv.proposedEnd || inv.proposedStart };
  const conflicts = h('div.prop-conflicts', { dataset: { testid: 'proposal-conflicts' } });
  let token = 0;
  const showConflicts = async (start, end) => {
    const my = ++token;
    const s = new Date(start), e = new Date(end);
    if (isNaN(s) || isNaN(e) || e <= s) { conflicts.innerHTML = ''; return; }
    const from = new Date(s.getTime() - 3600e3), to = new Date(e.getTime() + 3600e3);
    let events = [];
    try {
      const { eventsBetween } = await import('./calendar.js');
      events = await eventsBetween(from, to, { own: true });
    } catch (err) { console.warn(err); }
    if (my !== token) return;
    const seen = new Set();
    const around = events
      .filter((ev) => !ev.isAllDay && !ev.isCancelled && ev.id !== msg.eventId)
      .filter((ev) => new Date(ev.start) < to && new Date(ev.end) > from)
      .filter((ev) => { const k = ev.subject + '|' + ev.start + '|' + ev.end; if (seen.has(k)) return false; seen.add(k); return true; })
      .map((ev) => ({ ev, s: new Date(ev.start), e: new Date(ev.end) }));
    const hits = around.filter((x) => x.s < e && x.e > s && x.ev.showAs !== 'free');
    conflicts.innerHTML = '';
    conflicts.appendChild(h('div.prop-head' + (hits.length ? '.warn' : '.ok'), { dataset: { testid: 'proposal-conflict-summary' },
      html: icon(hits.length ? 'warning' : 'check', 15) + ' ' + esc(hits.length
        ? `${hits.length === 1 ? '1 Konflikt' : hits.length + ' Konflikte'} im Kalender zu dieser Zeit`
        : 'Keine Konflikte im Kalender zu dieser Zeit') }));
    const rows = [...around.map((x) => ({ ...x, hit: hits.includes(x) })), { s, e, self: true }]
      .sort((a, b) => a.s - b.s || (a.self ? -1 : 1));
    for (const r of rows) {
      conflicts.appendChild(h('div.prop-row' + (r.self ? '.self' : r.hit ? '.hit' : ''), { dataset: { testid: r.self ? 'proposal-slot' : r.hit ? 'proposal-conflict' : 'proposal-around' } },
        h('span.prop-time', `${fmtTime(r.s)} – ${fmtTime(r.e)}`),
        h('span.prop-title', r.self ? 'Vorgeschlagene Zeit' : (r.ev.subject || '(Kein Betreff)'))));
    }
  };

  const otherStart = h('input', { type: 'datetime-local', dataset: { testid: 'proposal-other-start' } });
  const otherEnd = h('input', { type: 'datetime-local', dataset: { testid: 'proposal-other-end' } });
  const other = h('div.rsp-propose', { hidden: true }, h('label', 'Beginn ', otherStart), h('label', 'Ende ', otherEnd));
  const onOther = () => {
    const s = new Date(otherStart.value), e = new Date(otherEnd.value);
    if (!isNaN(s) && !isNaN(e) && e > s) showConflicts(s.toISOString(), e.toISOString());
  };
  otherStart.addEventListener('change', () => {
    // Keep the length when the start moves.
    const len = new Date(slot.end) - new Date(slot.start);
    const s = new Date(otherStart.value);
    if (!isNaN(s) && len > 0) otherEnd.value = toLocalInput(new Date(s.getTime() + len).toISOString());
    onOther();
  });
  otherEnd.addEventListener('change', onOther);

  const panel = h('div.rp-respond.rp-proposal', { dataset: { testid: 'proposal-respond' } });
  const done = (text) => {
    for (const b of panel.querySelectorAll('.btn')) b.remove();
    other.remove();
    bar.dataset.answered = 'moved';
    bar.appendChild(h('span.ib-done', { dataset: { testid: 'proposal-done' } }, text));
  };
  const move = async (start, end) => {
    if (bar.dataset.answered) return;
    await call('move_event', { accountId, eventId: msg.eventId, start, end, sendUpdates: true });
    done('Termin verschoben auf ' + inviteRange(start, end, false));
    if (opts.onResponded) await opts.onResponded('moved', 'Termin verschoben – Teilnehmer werden informiert.');
    else { toast('Termin verschoben – Teilnehmer werden informiert.'); opts.onChanged && opts.onChanged(); }
  };

  const foot = h('div.rsp-foot', other, h('span.spacer'));
  const canMove = !!msg.eventId && !inv.isAllDay;
  if (canMove) {
    const accept = h('button.btn.small.primary', { type: 'button', dataset: { testid: 'proposal-accept' }, html: icon('accept', 15) + ' Vorschlag annehmen' });
    accept.addEventListener('click', busyClick(() => move(slot.start, slot.end), accept));
    const sendOther = h('button.btn.small.primary', { type: 'button', hidden: true, dataset: { testid: 'proposal-other-send' } }, 'Auf diese Zeit verschieben');
    sendOther.addEventListener('click', busyClick(async () => {
      const s = new Date(otherStart.value), e = new Date(otherEnd.value);
      if (isNaN(s) || isNaN(e) || e <= s) { toast('Bitte Beginn und Ende prüfen.'); return; }
      await move(s.toISOString(), e.toISOString());
    }, sendOther));
    const otherBtn = h('button.btn.small', { type: 'button', dataset: { testid: 'proposal-other-toggle' }, html: icon('clock', 15) + ' Andere Zeit…' });
    otherBtn.addEventListener('click', () => {
      const open = other.hidden;
      other.hidden = !open; sendOther.hidden = !open; accept.hidden = open;
      if (open && !otherStart.value) { otherStart.value = toLocalInput(slot.start); otherEnd.value = toLocalInput(slot.end); }
      if (open) onOther(); else showConflicts(slot.start, slot.end);
    });
    foot.append(sendOther, accept, otherBtn);
  }
  if (opts.onAction) {
    const decline = h('button.btn.small', { type: 'button', dataset: { testid: 'proposal-decline' }, title: 'Vorschlag ablehnen: dem Absender antworten, der Termin bleibt',
      html: icon('decline', 15) + ' Ablehnen & antworten' });
    decline.addEventListener('click', () => opts.onAction('reply', decline));
    foot.appendChild(decline);
  }
  panel.append(
    h('div.rsp-head', h('b', canMove ? 'Auf den Zeitvorschlag reagieren' : 'Zeitvorschlag'), h('span.spacer'),
      canMove ? h('span.dim', 'Teilnehmer werden über die neue Zeit informiert') : null),
    conflicts, foot);
  // The event as it is now: already on the proposed time, or not the user's to move.
  panel._setEvent = (ev) => {
    if (bar.dataset.answered) return;
    const same = (a, b) => a && b && new Date(a).getTime() === new Date(b).getTime();
    if (same(ev.start, slot.start) && same(ev.end, slot.end)) done('Termin liegt bereits auf der vorgeschlagenen Zeit');
    else if (ev.isOrganizer === false) {
      for (const b of panel.querySelectorAll('[data-testid^="proposal-accept"], [data-testid^="proposal-other"]')) b.remove();
      other.remove();
    }
  };
  showConflicts(slot.start, slot.end);
  return panel;
}

const FLAG_TEXT = { flagged: 'Zur Nachverfolgung gekennzeichnet', complete: 'Als erledigt markiert' };

/**
 * Renders a message into container.
 * opts: { accountId, config, onChanged(), onResponded(response) → Promise (meeting request answered),
 *         setCategories(cats) → Promise, onAction(name), moreItems: [] , onManageCategories() }
 */
export function renderMessage(container, msg, opts) {
  const { accountId, config } = opts;
  container.innerHTML = '';
  let allowRemote = !!(config && config.loadRemoteImages);
  const remote = hasRemoteContent(msg.bodyHtml);
  // Kanban lane markers ("[K_…]") stay hidden but must survive tag edits.
  let lanes = hiddenCats(msg.categories);
  let cats = visibleCats(msg.categories);
  let rule = recurrenceOf(msg);

  const card = h('article.rp-card');
  const from = msg.from || { name: '(Unbekannt)', address: '' };

  // ---- title row: subject + tags (top right)
  const tags = h('div.rp-tags', { dataset: { testid: 'rp-tags' } });
  const renderTags = () => {
    tags.innerHTML = cats.map((c) => pillHtml(accountId, c, !!opts.setCategories)).join('');
    if (opts.setCategories) {
      const add = h('button.tag-add', { type: 'button', title: 'Kategorien zuweisen (T)', dataset: { testid: 'tag-add' }, html: icon('tag', 15) + `<span>${isMobile ? 'Kategorie' : cats.length ? '' : 'Tag'}</span>` + icon('plus', 12) });
      add.addEventListener('click', () => openPicker(add));
      tags.appendChild(add);
    }
  };
  const applyCats = async (next) => {
    cats = next;
    renderTags();
    await opts.setCategories([...next, ...lanes]);
  };
  const openPicker = (anchor) => openTagPicker(anchor || tags.querySelector('.tag-add'), {
    accountId,
    assigned: () => cats,
    onToggle: (name, on) => applyCats(on ? [...cats, name] : cats.filter((c) => c !== name)),
    onManage: opts.onManageCategories,
  });
  tags.addEventListener('click', (e) => {
    const x = e.target.closest('.tp-x');
    if (!x) return;
    const name = x.closest('.tag-pill').dataset.name;
    applyCats(cats.filter((c) => c !== name)).catch(reportError);
  });
  renderTags();
  container._openTagPicker = () => openPicker();

  // recurring task badge (click: change / remove)
  const rec = h('span.rp-rec', { dataset: { testid: 'rp-rec' } });
  const renderRec = () => {
    rec.innerHTML = '';
    if (!rule) return;
    const b = h('button.rec-btn', { type: 'button', title: 'Wiederholung ändern', html: recurrenceBadgeHtml(rule) });
    if (opts.setRecurrence) b.addEventListener('click', () => showMenuAt(b, recurrenceMenuItems(rule, (k) => applyRule(k))));
    rec.appendChild(b);
  };
  const applyRule = async (k) => {
    rule = k;
    lanes = [...lanes.filter((c) => !isRecurrenceCategory(c)), ...(k ? [recurrenceCategory(k)] : [])];
    renderRec();
    try { await opts.setRecurrence(k); } catch (e) { reportError(e); }
  };
  renderRec();
  container._setRecurrence = opts.setRecurrence ? applyRule : null;

  const titleRow = h('div.rp-titlerow',
    h('h1.rp-subject', { title: msg.subject || '' }, msg.subject || '(Kein Betreff)'),
    rec, tags);

  // ---- sender row
  const act = (name, ic, title, testid) => h('button.icon-btn', { type: 'button', title, 'aria-label': title, dataset: { testid }, html: icon(ic, 18), onclick: (e) => opts.onAction && opts.onAction(name, e.currentTarget) });
  const actions = opts.onAction ? h('div.rp-actions',
    act('reply', 'reply', 'Antworten (Strg+R)', 'rp-reply'),
    act('replyAll', 'replyAll', 'Allen antworten (Strg+Umschalt+R)', 'rp-replyall'),
    act('forward', 'forward', 'Weiterleiten (Strg+F)', 'rp-forward'),
    act('delegate', 'people', 'Delegieren: weiterleiten und als Aufgabe nachverfolgen', 'rp-delegate'),
    h('span.rp-actsep'),
    act('more', 'more', 'Weitere Aktionen', 'rp-more')) : null;

  const recip = h('div.rp-recips');
  const toList = msg.to || [];
  const ccList = msg.cc || [];
  const LIMIT = 4;
  const lines = [];
  if (toList.length) lines.push(['An', toList]);
  if (ccList.length) lines.push(['Cc', ccList]);
  if ((msg.bcc || []).length) lines.push(['Bcc', msg.bcc]);
  const renderRecips = (expanded) => {
    recip.innerHTML = '';
    for (const [lbl, list] of lines) {
      const shown = expanded ? list : list.slice(0, LIMIT);
      const line = h('div.rp-line', h('span.rp-lbl', lbl + ':'), h('span.rp-val', { html: addrList(shown) }));
      if (!expanded && list.length > LIMIT) {
        line.appendChild(h('button.linkbtn', { type: 'button', onclick: () => renderRecips(true) }, `+${list.length - LIMIT} weitere`));
      }
      recip.appendChild(line);
    }
  };
  renderRecips(false);

  const fromRow = h('div.rp-fromrow',
    h('div.avatar.lg', { style: { background: avatarColor(from.address || from.name) } }, initials(from.name, from.address)),
    h('div.rp-fromblock',
      h('div.rp-from', h('span.rp-fromname', { dataset: from.address ? { addr: from.address, name: from.name || '' } : {} }, from.name || from.address), from.address && from.name && from.name !== from.address ? h('span.rp-fromaddr', from.address) : null),
      recip),
    h('div.rp-meta',
      h('div.rp-date', fmtDateTime(new Date(msg.receivedAt || msg.sentAt))),
      actions));

  card.append(titleRow, fromRow);

  // ---- info bars
  const bars = h('div.rp-bars');
  if (msg.dueAt && opts.snoozed) {
    bars.appendChild(h('div.infobar.snooze', { html: icon('snooze', 16) + ' Auf Wiedervorlage bis ' + esc(fmtSnoozeTarget(new Date(msg.dueAt))) }));
  } else if (msg.flag && msg.flag !== 'notFlagged') {
    bars.appendChild(h('div.infobar.flag', { html: icon('flag', 16, msg.flag === 'flagged' ? 'flagged' : '') + ' ' + esc(FLAG_TEXT[msg.flag]) + (msg.flag === 'flagged' && msg.dueAt ? ' – fällig ' + esc(fmtSnoozeTarget(new Date(msg.dueAt))) : '') }));
  }
  if (msg.signed) bars.appendChild(h('div.infobar.signed', { dataset: { testid: 'rp-signed' }, title: 'Die Signatur selbst wird von lettertask nicht geprüft.', html: icon('lock', 16) + ` Diese Nachricht wurde${from.address ? ' von ' + esc(from.address) : ''} digital signiert.` }));
  if (msg.importance === 'high') bars.appendChild(h('div.infobar.important', { html: icon('important', 16) + ' Diese Nachricht wurde mit hoher Wichtigkeit gesendet.' }));
  const inv = msg.invite || null;
  const cancelled = inv && inv.messageType === 'meetingCancelled';
  const response = inv && /^meeting(Accepted|TenativelyAccepted|TentativelyAccepted|Declined|Response)/.test(inv.messageType);
  if (msg.isMeetingRequest || inv) {
    const proposal = !!(inv && inv.proposedStart);
    const title = cancelled ? 'Termin abgesagt' : proposal ? 'Neue Zeit vorgeschlagen' : response ? 'Antwort auf eine Besprechung'
      : inv && inv.previousStart ? 'Besprechungsanfrage – Termin verschoben' : 'Besprechungsanfrage';
    const bar = h('div.infobar.meeting', { dataset: { testid: 'meeting-bar' } }, h('span.ib-text', { html: icon('calendar', 16) + ' ' + esc(title) }), h('span.spacer'));
    const answerText = responseText(inv && inv.messageType);
    if (response && answerText) bar.appendChild(h('span.ib-answer', { dataset: { testid: 'meeting-answer' } }, answerText));
    const DONE = { accept: 'Zugesagt', tentativelyAccept: 'Mit Vorbehalt zugesagt', decline: 'Abgelehnt' };
    // Outlook-like answer panel: note to the organizer, notify on/off, other time.
    const canAnswer = msg.isMeetingRequest && msg.eventId;
    const note = h('textarea.rsp-note', { rows: 2, placeholder: 'Optionale Nachricht an Organisator', dataset: { testid: 'meeting-note' } });
    const notify = h('input', { type: 'checkbox', checked: true, dataset: { testid: 'meeting-notify' } });
    const propStart = h('input', { type: 'datetime-local', dataset: { testid: 'propose-start' } });
    const propEnd = h('input', { type: 'datetime-local', dataset: { testid: 'propose-end' } });
    const propose = h('div.rsp-propose', { hidden: true },
      h('label', 'Beginn ', propStart), h('label', 'Ende ', propEnd));
    let panel = null;
    const answer = async (response, proposal) => {
      // Answered once is answered: the buttons do not come back.
      if (bar.dataset.answered) return;
      const args = { accountId, eventId: msg.eventId, response, comment: note.value.trim(), sendResponse: notify.checked };
      if (proposal) args.proposedNewTime = proposal;
      await call('respond_event', args);
      bar.dataset.answered = response;
      for (const b of bar.querySelectorAll('.btn')) b.remove();
      if (panel) panel.remove();
      bar.appendChild(h('span.ib-done', { dataset: { testid: 'meeting-answered' } }, DONE[response] + (proposal ? ' · andere Zeit vorgeschlagen' : '')));
      if (opts.onResponded) await opts.onResponded(response);
      else { toast('Antwort gesendet.'); opts.onChanged && opts.onChanged(); }
    };
    const mk = (label, ic, response) => h('button.btn.small', {
      onclick: busyClick(() => answer(response), bar), html: icon(ic, 15) + ' ' + esc(label),
    });
    if (canAnswer) {
      bar.append(mk('Annehmen', 'accept', 'accept'), mk('Mit Vorbehalt', 'tentative', 'tentativelyAccept'), mk('Ablehnen', 'decline', 'decline'));
      const sendProposal = h('button.btn.small.primary', { type: 'button', hidden: true, dataset: { testid: 'propose-send' } }, 'Vorschlag senden (mit Vorbehalt)');
      sendProposal.addEventListener('click', busyClick(async () => {
        const s = new Date(propStart.value), e = new Date(propEnd.value);
        if (isNaN(s) || isNaN(e) || e <= s) { toast('Bitte Beginn und Ende des Vorschlags prüfen.'); return; }
        notify.checked = true;
        await answer('tentativelyAccept', { start: s.toISOString(), end: e.toISOString() });
      }, sendProposal));
      const proposeBtn = h('button.btn.small', { type: 'button', dataset: { testid: 'propose-toggle' }, html: icon('clock', 15) + ' Andere Zeit vorschlagen' });
      proposeBtn.addEventListener('click', () => {
        const open = propose.hidden;
        propose.hidden = !open; sendProposal.hidden = !open;
        if (open && !propStart.value) {
          const st = inv && inv.start, en = inv && inv.end;
          if (st) { propStart.value = toLocalInput(st); propEnd.value = toLocalInput(en || st); }
        }
      });
      panel = h('div.rp-respond', { dataset: { testid: 'meeting-respond' } },
        h('div.rsp-head', h('b', 'Auf dieses Ereignis antworten'), h('span.spacer'),
          h('label.rsp-notify', { title: 'Antwort per Mail an den Organisator senden' }, notify, ' Organisator benachrichtigen')),
        note,
        h('div.rsp-foot', propose, h('span.spacer'), sendProposal, proposeBtn));
    }
    if (proposal) panel = proposalPanel(msg, inv, bar, accountId, opts);
    bars.appendChild(bar);
    // When, how long, how often: the mail body (e.g. a bare Teams link) rarely says.
    // The mail's own times show at once; the event adds series, organizer, attendees.
    const details = h('div.rp-invite', { dataset: { testid: 'invite-details' } });
    bars.appendChild(details);
    if (panel) bars.appendChild(panel);
    if (inv) renderInvite(details, null, inv);
    if (msg.eventId) {
      call('get_event', { accountId, eventId: msg.eventId }, { silent: true })
        .then((ev) => { if (ev) { renderInvite(details, ev, inv); if (panel && panel._setEvent) panel._setEvent(ev); } })
        .catch(() => {});
    }
  }
  if (opts.delegation && opts.onDelegationDone) {
    const d = opts.delegation;
    const bar = h('div.infobar.delegation', { dataset: { testid: 'delegation-bar' } },
      h('span.ib-text', { html: icon('people', 16) + `<span>Antwort auf die an <b>${esc(d.name)}</b> delegierte Aufgabe „${esc(d.subject)}“</span>` }),
      h('span.spacer'));
    bar.appendChild(h('button.btn.small.success', {
      type: 'button', dataset: { testid: 'delegation-done' },
      title: 'Delegierte Aufgabe und diese Antwort archivieren',
      onclick: busyClick(() => opts.onDelegationDone(), bar),
      html: icon('check', 15) + ' Aufgabe erledigt &amp; archivieren',
    }));
    bars.appendChild(bar);
  }
  let remoteBar = null;
  // "Bilder herunterladen" is remembered per sender (only on this device).
  const sender = (from.address || '').toLowerCase();
  const trusted = !!sender && trustedSenders().has(sender);
  if (remote && !allowRemote && trusted) allowRemote = true;
  if (remote && !allowRemote) {
    remoteBar = h('div.infobar.remote', { role: 'button', title: 'Bilder herunterladen', dataset: { testid: 'remote-bar' } },
      h('span.ib-text', { html: icon('image', 16) + ' Externe Bilder wurden zum Schutz Ihrer Privatsphäre blockiert.' }),
      h('span.spacer'),
      h('span.linkbtn', sender ? 'Bilder herunterladen (immer für diesen Absender)' : 'Bilder herunterladen'));
    remoteBar.addEventListener('click', () => {
      allowRemote = true;
      if (sender) setTrustedSender(sender, true);
      remoteBar.remove();
      mountBody(bodyHost, msg.bodyHtml, { allowRemote, mailboxId: msg.mailboxId });
    });
    bars.appendChild(remoteBar);
  } else if (remote && trusted) {
    const undo = h('div.infobar', { dataset: { testid: 'remote-trusted' } },
      h('span.ib-text', { html: icon('image', 16) + ` Bilder von ${esc(sender)} werden immer geladen.` }),
      h('span.spacer'),
      h('button.linkbtn', { type: 'button', onclick: () => { setTrustedSender(sender, false); undo.remove(); toast('Bilder dieses Absenders werden wieder blockiert.'); } }, 'Nicht mehr automatisch laden'));
    bars.appendChild(undo);
  }
  if (bars.childNodes.length) card.appendChild(bars);

  if (msg.attachments && msg.attachments.length) {
    const strip = h('div.rp-attachments');
    for (const a of msg.attachments) {
      const ext = fileExt(a.name);
      // Calendar files go into the calendar (adjusted first in the event window).
      const ics = isIcs(a) && canImportIcs();
      const ref = { mailboxId: msg.mailboxId, messageId: msg.id, attachmentId: a.id };
      const importIt = () => importIcsAttachment(ref).catch(reportError);
      const el = h('button.attachment', { type: 'button', title: `${a.name} (${fmtSize(a.size)}) – ${ics ? 'Klicken zum Importieren in den Kalender' : 'Klicken zum Öffnen'}, Rechtsklick für mehr` },
        h('span.att-ic', { html: icon(fileIcon(a), 18) }),
        h('span.att-text', h('span.att-name', a.name), h('span.att-size', [ext, fmtSize(a.size)].filter(Boolean).join(' · '))));
      const dl = (action) => call('download_attachment', { mailboxId: msg.mailboxId, messageId: msg.id, attachmentId: a.id, action })
        .then((p) => { if (p && action === 'save') toast('Gespeichert: ' + p); })
        .catch(reportError);
      if (ics) el.dataset.ics = '1';
      el.addEventListener('click', () => (ics ? importIt() : dl('open')));
      bindAttachmentDrag(el, msg, a);
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu([
          ics ? { label: 'In Kalender importieren…', icon: 'calendarNew', onClick: importIt } : null,
          { label: 'Öffnen', icon: 'open', onClick: () => dl('open') },
          { label: 'Speichern unter…', icon: 'save', onClick: () => dl('save') },
        ], e.clientX, e.clientY);
      });
      strip.appendChild(el);
    }
    card.appendChild(strip);
  }

  const bodyHost = h('div.rp-body');
  card.appendChild(bodyHost);
  container.appendChild(card);
  mountBody(bodyHost, msg.bodyHtml, { allowRemote, mailboxId: msg.mailboxId });
}

/** Standard "⋯" menu for a message. */
export function showMoreMenu(anchor, items) {
  showMenuAt(anchor, items);
}

export function printMessage(container) {
  const f = (container || document).querySelector('.mail-frame');
  if (f && f.contentWindow) f.contentWindow.print(); else window.print();
}

export { fmtAddress };
