const { test, expect } = require('@playwright/test');
const { openApp, select, popupFrom, api } = require('./helpers');

async function openSignatures(page) {
  await page.locator('[data-testid=app-menu]').click();
  await page.locator('[data-testid=menu-signatures]').click();
  await expect(page.locator('.sig-panel')).toBeVisible();
}

async function typeSig(page, text) {
  const body = page.frameLocator('.sig-editor-box iframe.editor-frame').locator('body');
  await body.click();
  await page.keyboard.type(text);
}

function editorBody(popup) {
  return popup.frameLocator('iframe.editor-frame').locator('body');
}

test('Signaturen anlegen, Standard wählen und Einfügeregeln speichern', async ({ page }) => {
  await openApp(page);
  await openSignatures(page);
  const items = page.locator('[data-testid=sig-item]');
  const before = await items.count();

  await page.locator('[data-testid=sig-new]').click();
  await page.locator('input[name=sigName]').fill('Geschäftlich');
  await typeSig(page, 'Beste Grüße, Max Mustermann – Contoso GmbH');
  await page.locator('[data-testid=sig-new]').click();
  await page.locator('input[name=sigName]').fill('Kurz');
  await typeSig(page, 'VG Max');
  await expect(items).toHaveCount(before + 2);

  // "Kurz" becomes the default
  const kurz = items.filter({ hasText: 'Kurz' });
  await kurz.hover();
  await kurz.locator('[data-testid=sig-default]').click();
  await expect(kurz.locator('.sig-star')).toHaveClass(/on/);
  // defaults: new + reply on, forward off
  await expect(page.locator('input[name=useOnNew]')).toBeChecked();
  await expect(page.locator('input[name=useOnReply]')).toBeChecked();
  await expect(page.locator('input[name=useOnForward]')).not.toBeChecked();
  await page.locator('#settings-ok').click();
  await expect(page.locator('.modal-overlay')).toHaveCount(0);

  const accountId = (await api(page, 'list_accounts'))[0].id;
  const saved = await api(page, 'get_signatures', { accountId });
  const def = saved.signatures.find((s) => s.id === saved.defaultId);
  expect(def.name).toBe('Kurz');
  expect(saved.signatures.map((s) => s.name)).toEqual(expect.arrayContaining(['Geschäftlich', 'Kurz']));

  // persists after reload
  await page.reload();
  await openSignatures(page);
  await expect(items.filter({ hasText: 'Geschäftlich' })).toHaveCount(1);
  await expect(items.filter({ hasText: 'Kurz' }).locator('.sig-star')).toHaveClass(/on/);
  await items.filter({ hasText: 'Geschäftlich' }).click();
  await expect(page.frameLocator('.sig-editor-box iframe.editor-frame').locator('body')).toContainText('Contoso GmbH');
  await page.keyboard.press('Escape');
});

test('Standardsignatur bei Neu und Antwort, nicht bei Weiterleitung; Wechsel per Dropdown', async ({ page }) => {
  await openApp(page);
  // new mail → default signature
  let popup = await popupFrom(page, () => page.locator('[data-testid=tb-new]').click());
  await expect(editorBody(popup).locator('.signature')).toContainText('VG Max');
  // switch via dropdown replaces the block
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('.menu-item', { hasText: 'Geschäftlich' }).click();
  await expect(editorBody(popup).locator('.signature')).toHaveCount(1);
  await expect(editorBody(popup).locator('.signature')).toContainText('Contoso GmbH');
  await expect(editorBody(popup).locator('.signature')).not.toContainText('VG Max');
  // "Keine Signatur" removes it
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('[data-testid=sigpick-none]').click();
  await expect(editorBody(popup).locator('.signature')).toHaveCount(0);
  await popup.close({ runBeforeUnload: false });

  // reply → present
  await select(page, 'Rückfrage Artikelstammdaten');
  popup = await popupFrom(page, () => page.locator('[data-testid=tb-reply]').click());
  await expect(popup.locator('#subject')).toHaveValue(/Rückfrage/);
  await expect(editorBody(popup).locator('.signature')).toContainText('VG Max');
  await popup.close({ runBeforeUnload: false });

  // forward → absent (useOnForward is off)
  popup = await popupFrom(page, () => page.locator('[data-testid=tb-forward]').click());
  await expect(popup.locator('#subject')).toHaveValue(/Rückfrage/);
  await expect(editorBody(popup)).toContainText('Rückfrage', { timeout: 10_000 });
  await expect(editorBody(popup).locator('.signature')).toHaveCount(0);
  // but can be added manually: inserted above the quote
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('.menu-item', { hasText: 'Kurz' }).click();
  await expect(editorBody(popup).locator('.signature')).toContainText('VG Max');
  const first = await editorBody(popup).evaluate((b) => { const s = b.querySelector('.signature'); return [...b.children].indexOf(s); });
  expect(first).toBeLessThan(3);
  await popup.close({ runBeforeUnload: false });
});

test('Nachträglich eingefügte Signatur landet an der Cursorposition', async ({ page }) => {
  await openApp(page);
  const popup = await popupFrom(page, () => page.locator('[data-testid=tb-new]').click());
  const body = editorBody(popup);
  await expect(body.locator('.signature')).toContainText('VG Max');
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('[data-testid=sigpick-none]').click();
  await expect(body.locator('.signature')).toHaveCount(0);

  // Three lines; the caret goes into the empty middle one.
  await body.evaluate((b) => { b.innerHTML = '<div>Hallo Anna,</div><div><br></div><div>Ende</div>'; });
  await body.click();
  await body.evaluate((b) => {
    const r = b.ownerDocument.createRange();
    r.setStart(b.children[1], 0); r.collapse(true);
    const s = b.ownerDocument.getSelection(); s.removeAllRanges(); s.addRange(r);
  });
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('.menu-item', { hasText: 'Kurz' }).click();
  await expect(body.locator('.signature')).toContainText('VG Max');
  expect(await body.evaluate((b) => [...b.children].map((c) => (c.classList.contains('signature') ? 'SIG' : c.textContent)))).toEqual(['Hallo Anna,', 'SIG', 'Ende']);

  // Caret inside a line with text: the line is split there.
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('[data-testid=sigpick-none]').click();
  await body.evaluate((b) => {
    b.innerHTML = '<div>Vorher Nachher</div>';
    const r = b.ownerDocument.createRange();
    r.setStart(b.firstChild.firstChild, 7); r.collapse(true);
    const s = b.ownerDocument.getSelection(); s.removeAllRanges(); s.addRange(r);
  });
  await popup.locator('[data-testid=compose-signature]').click();
  await popup.locator('.menu-item', { hasText: 'Kurz' }).click();
  expect(await body.evaluate((b) => [...b.children].map((c) => (c.classList.contains('signature') ? 'SIG' : c.textContent)))).toEqual(['Vorher ', 'SIG', 'Nachher']);
  await popup.close({ runBeforeUnload: false });
});

// Pastes into the signature editor like the browser would (clipboard event with
// HTML and/or an image file). In `html`, {{data}} / {{blob}} stand for PNG as
// data: or blob: URL; `file` also puts the PNG itself on the clipboard.
// 4×3 px red PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAEklEQVR4nGM4wMDwHxkzEBQAABIxFPWBseCeAAAAAElFTkSuQmCC';

async function pasteIntoSig(page, { html = '', file = false }) {
  const f = await (await page.locator('.sig-editor-box iframe.editor-frame').elementHandle()).contentFrame();
  await f.locator('body').click();
  // Synchronous on purpose: the sandboxed editor frame runs no scripts of its
  // own, so promise callbacks queued in its realm would never run.
  await f.evaluate(({ html, file, png }) => {
    const blob = new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' });
    html = html.replaceAll('{{data}}', 'data:image/png;base64,' + png).replaceAll('{{blob}}', () => URL.createObjectURL(blob));
    const dt = new DataTransfer();
    if (html) dt.setData('text/html', html);
    if (file) dt.items.add(new File([blob], 'logo.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { html, file, png: PNG });
}

async function savedSig(page, name) {
  await page.locator('#settings-ok').click();
  await expect(page.locator('.modal-overlay')).toHaveCount(0);
  const accountId = (await api(page, 'list_accounts'))[0].id;
  const saved = await api(page, 'get_signatures', { accountId });
  return saved.signatures.find((s) => s.name === name);
}

test('Aus einer Mail kopierte HTML-Signatur mit Bild wird gespeichert', async ({ page }) => {
  await openApp(page);
  await openSignatures(page);
  await page.locator('[data-testid=sig-new]').click();
  // focused once the editor has loaded the new (empty) signature
  await expect(page.locator('input[name=sigName]')).toBeFocused();
  await page.locator('input[name=sigName]').fill('Eingefügt');
  await pasteIntoSig(page, { html: '<html><head><style>p.MsoNormal{margin:0}</style></head><body><!--StartFragment--><p class="MsoNormal">Viele Grüße<o:p></o:p></p><p><img src="{{data}}" width="120"></p><p>Contoso GmbH</p><!--EndFragment--></body></html>' });
  await expect(page.frameLocator('.sig-editor-box iframe.editor-frame').locator('img')).toHaveCount(1);
  const sig = await savedSig(page, 'Eingefügt');
  expect(sig.html).toContain('Contoso GmbH');
  expect(sig.html).toMatch(/<img[^>]+src="data:image\/png;base64,/);
});

test('Eingefügte blob:-Bilder und reine Bilder werden als data-URL eingebettet', async ({ page }) => {
  await openApp(page);
  await openSignatures(page);
  await page.locator('[data-testid=sig-new]').click();
  // focused once the editor has loaded the new (empty) signature
  await expect(page.locator('input[name=sigName]')).toBeFocused();
  await page.locator('input[name=sigName]').fill('Blob');
  // WebKit hands out pasted images as blob: URLs.
  await pasteIntoSig(page, { html: '<p>Logo:</p><img src="{{blob}}">' });
  const imgs = page.frameLocator('.sig-editor-box iframe.editor-frame').locator('img');
  await expect(imgs.first()).toHaveAttribute('src', /^data:image\/png;base64,/);
  // Image only on the clipboard (no HTML).
  await pasteIntoSig(page, { file: true });
  await expect(imgs).toHaveCount(2);
  const sig = await savedSig(page, 'Blob');
  expect(sig.html).not.toContain('blob:');
  expect(sig.html.match(/src="data:image\/png;base64,/g)).toHaveLength(2);
});
