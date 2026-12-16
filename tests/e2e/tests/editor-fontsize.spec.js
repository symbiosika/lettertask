const { test, expect } = require('@playwright/test');
const { openApp, popupFrom } = require('./helpers');

test('Schriftgrad: 12 und 13 pt stehen zur Wahl und werden in pt gesetzt', async ({ page }) => {
  await openApp(page);
  const popup = await popupFrom(page, () => page.locator('[data-testid=tb-new]').click());
  await expect(popup.locator('body[data-ready="1"]')).toHaveCount(1);
  const frame = await (await popup.locator('iframe.editor-frame').elementHandle()).contentFrame();
  await frame.evaluate(() => { document.body.innerHTML = '<p>Hallo <span style="font-size:18pt">Welt</span> da</p>'; });
  await popup.waitForTimeout(1200);

  const select = popup.locator('[data-testid=ed-size]');
  const options = await select.locator('option').allTextContents();
  expect(options).toEqual(expect.arrayContaining(['11', '12', '13', '14']));

  // Whole line selected: 13pt, the inner 18pt gives way.
  await frame.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector('p'));
    const s = document.getSelection(); s.removeAllRanges(); s.addRange(r);
  });
  await select.selectOption('13');
  const sizes = () => frame.evaluate(() => [...document.body.querySelectorAll('*')]
    .map((e) => e.style.fontSize).filter(Boolean));
  await expect.poll(sizes).toEqual(['13pt']);
  const px = await frame.evaluate(() => getComputedStyle(document.body.querySelector('[style*="font-size"]')).fontSize);
  expect(parseFloat(px)).toBeCloseTo(13 / 0.75, 0);

  await select.selectOption('12');
  await expect.poll(sizes).toEqual(['12pt']);
});
