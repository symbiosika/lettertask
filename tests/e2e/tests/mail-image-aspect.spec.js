const { test, expect } = require('@playwright/test');
const { openApp } = require('./helpers');

// Pictures wider than the reading pane are shrunk by max-width:100%. A fixed
// height from the mail (inches from Outlook, a <style> rule, !important) must
// not stay behind, or the picture is squeezed horizontally.
test('Bilder im Lesebereich werden nicht verzerrt', async ({ page }) => {
  await openApp(page);
  const ratios = await page.evaluate(async () => {
    const { mountBody } = await import('/js/mailview.js');
    const pic = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="#48c"/></svg>');
    const html =
      '<style>.shot{height:450px!important}</style>' +
      `<img id="a" src="${pic}" style="width:12.5in;height:6.25in">` +
      `<img id="b" class="shot" src="${pic}" width="900">` +
      `<img id="c" src="${pic}" width="1200" height="600" style="width:1200px;height:600px">` +
      `<img id="d" src="${pic}" width="1" height="1">` +
      `<p style="width:300px"><img id="e" src="${pic}" width="200" height="100"></p>`;
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:900px;display:flex;z-index:9999';
    document.body.appendChild(host);
    const frame = mountBody(host, html, { allowRemote: false, mailboxId: '' });
    await new Promise((r) => frame.addEventListener('load', () => setTimeout(r, 50), { once: true }));
    const doc = frame.contentDocument;
    const r = {};
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      const im = doc.getElementById(id);
      r[id] = { w: im.offsetWidth, h: im.offsetHeight };
    }
    // Narrower pane: still proportional.
    host.style.width = '300px';
    await new Promise((res) => setTimeout(res, 200));
    const b = doc.getElementById('b');
    r.bNarrow = { w: b.offsetWidth, h: b.offsetHeight };
    return r;
  });
  const ratio = (s) => s.w / s.h;
  // a: 1200x600 in inches -> 2:1
  expect(ratio(ratios.a)).toBeCloseTo(2, 1);
  expect(ratios.a.w).toBeLessThan(500);
  // b: 900x450 from a stylesheet rule with !important -> 2:1
  expect(ratio(ratios.b)).toBeCloseTo(2, 1);
  expect(ratios.b.w).toBeLessThan(500);
  expect(ratio(ratios.bNarrow)).toBeCloseTo(2, 1);
  expect(ratios.bNarrow.w).toBeLessThan(300);
  expect(ratio(ratios.c)).toBeCloseTo(2, 1);
  // spacer and small pictures keep their size
  expect(ratios.d).toEqual({ w: 1, h: 1 });
  expect(ratios.e).toEqual({ w: 200, h: 100 });
});
