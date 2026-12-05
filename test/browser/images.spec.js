import { expect, test } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler } from '../../src/index.js';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAQH/AU+4DgAAAABJRU5ErkJggg==', 'base64');

let server, base, dir;
test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'afp-images-'));
  const handler = createHandler({ dir, author: () => ({ name: 'Test', email: 'test@example.com' }) });
  server = createServer((req, res) => handler(req, res, () => {
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Page</h1><p id="target">Target</p><script src="/__afp/client.js"></script>');
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(() => server.close());

test('paste and attach images; saving a new comment ends Feedback mode', async ({ page, browserName }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ json: { version: '0.0.0' } }));
  await page.goto(`${base}/`);
  const feedback = page.getByRole('button', { name: 'Feedback', exact: true });
  await feedback.click();
  await page.locator('#target').click();
  const editor = page.locator('agent-feedback-pins .editor');
  await editor.locator('textarea').fill('With two screenshots');

  // Paste one image into the comment box: a real image on the clipboard, then Ctrl+V.
  await page.context().grantPermissions(browserName === 'chromium' ? ['clipboard-read', 'clipboard-write'] : []).catch(() => {});
  await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 8, height: 8 });
    canvas.getContext('2d').fillRect(0, 0, 8, 8);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  await editor.locator('textarea').press('ControlOrMeta+V');
  await expect(editor.locator('.thumbs img')).toHaveCount(1);
  // ...and attach another.
  await editor.locator('input[type=file]').setInputFiles({ name: 'attached.png', mimeType: 'image/png', buffer: PNG });
  await expect(editor.locator('.thumbs img')).toHaveCount(2);
  // A wrong type is refused in the editor.
  await editor.locator('input[type=file]').setInputFiles({ name: 'drawing.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await expect(editor.locator('.err')).toHaveText('Images must be PNG, JPEG, GIF or WebP.');

  await editor.getByRole('button', { name: 'Save' }).click();
  // Feedback mode is over: no editor, no panel, the button is no longer pressed.
  await expect(page.locator('agent-feedback-pins .panel')).toHaveCount(0);
  await expect(feedback).toHaveAttribute('aria-pressed', 'false');

  const items = readFileSync(join(dir, 'feedback.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(items[0].images).toEqual(['images/1-1.png', 'images/1-2.png']);
  expect(existsSync(join(dir, 'images/1-2.png'))).toBe(true);
  expect(readFileSync(join(dir, 'COMMENTS.md'), 'utf8')).toContain('`images/1-1.png`, `images/1-2.png`');

  // Reopening shows the saved images as thumbnails, loaded from the collector.
  await feedback.click();
  const thumbs = page.locator('agent-feedback-pins .panel .thumbs img');
  await expect(thumbs).toHaveCount(2);
  await expect.poll(() => thumbs.first().evaluate((img) => img.complete && img.naturalWidth)).toBe(8);
});

test('editing a comment keeps Feedback mode on', async ({ page }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ json: { version: '0.0.0' } }));
  await page.goto(`${base}/`);
  // Its label is "Done" while Feedback mode is on, so find the button by its element.
  const feedback = page.locator('agent-feedback-pins-button .button-layer button');
  await feedback.click();
  await page.locator('#target').click();
  await page.locator('agent-feedback-pins .editor textarea').fill('First');
  await page.locator('agent-feedback-pins .editor').getByRole('button', { name: 'Save' }).click();
  await feedback.click();
  await page.locator('agent-feedback-pins .pin').click();
  const editor = page.locator('agent-feedback-pins .editor');
  await editor.locator('textarea').fill('First, edited');
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(feedback).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('agent-feedback-pins .panel')).toContainText('First, edited');
});
