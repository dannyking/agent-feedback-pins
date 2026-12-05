import { expect, test } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler } from '../../src/index.js';

// A page with a sidebar that closes by sliding out of an overflow-hidden frame, as many do.
const PAGE = `<style>
  body { margin: 0; font-family: sans-serif; }
  #frame { position: absolute; left: 40px; top: 120px; width: 300px; height: 300px; overflow: hidden; border: 1px solid #ccc; }
  #sidebar { width: 300px; transition: transform .2s; }
  #frame.closed #sidebar { transform: translateX(-100%); }
  #mover { position: absolute; left: 500px; top: 150px; width: 160px; height: 60px; background: lightblue; }
</style>
<div id="frame"><nav id="sidebar"><button id="link">Sidebar link</button></nav></div>
<div id="mover">Moves</div>
<script src="/__afp/client.js"></script>`;

let server, base;
test.beforeEach(async () => {
  const handler = createHandler({ dir: mkdtempSync(join(tmpdir(), 'afp-pins-')), author: () => ({ name: 'Test', email: 'test@example.com' }) });
  server = createServer((req, res) => handler(req, res, () => {
    res.setHeader('content-type', 'text/html');
    res.end(PAGE);
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterEach(() => server.close());

const feedbackButton = (page) => page.locator('agent-feedback-pins-button .button-layer button');

async function comment(page, selector, text) {
  await feedbackButton(page).click();
  await page.locator(selector).click();
  await page.locator('agent-feedback-pins .editor textarea').fill(text);
  await page.locator('agent-feedback-pins .editor').getByRole('button', { name: 'Save' }).click();
}

test('pins show #, follow their element, and hide when it is hidden, gone or clipped away', async ({ page }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ json: { version: '0.0.0' } }));
  await page.goto(`${base}/`);
  await comment(page, '#link', 'Sidebar comment');
  await comment(page, '#mover', 'Mover comment');
  await feedbackButton(page).click();
  const sidebarPin = page.locator('agent-feedback-pins .pin', { hasText: '#1' });
  const moverPin = page.locator('agent-feedback-pins .pin', { hasText: '#2' });
  await expect(sidebarPin).toHaveText('#1');
  await expect(page.locator('agent-feedback-pins .panel .num').first()).toHaveText('#1');

  // The pin sits at its element's top-right corner, and follows it when it moves.
  const corner = async () => {
    const r = await page.locator('#mover').boundingBox();
    const p = await moverPin.boundingBox();
    return Math.max(Math.abs(p.x - (r.x + r.width - 12)), Math.abs(p.y - (r.y - 10)));
  };
  await expect.poll(corner).toBeLessThan(1);
  await page.locator('#mover').evaluate((el) => { el.style.left = '700px'; el.style.top = '300px'; });
  await expect.poll(corner).toBeLessThan(1);

  // Hidden with display, visibility or opacity: no pin; shown again: the pin is back.
  for (const hide of ['display: none', 'visibility: hidden', 'opacity: 0']) {
    await page.locator('#mover').evaluate((el, css) => el.setAttribute('style', `${el.getAttribute('style')}; ${css}`), hide);
    await expect(moverPin).toBeHidden();
    await page.locator('#mover').evaluate((el) => el.setAttribute('style', 'left: 700px; top: 300px'));
    await expect(moverPin).toBeVisible();
  }

  // A sidebar sliding out of its overflow-hidden frame takes its pin with it.
  await expect(sidebarPin).toBeVisible();
  await page.locator('#frame').evaluate((el) => el.classList.add('closed'));
  await expect(sidebarPin).toBeHidden();
  await page.locator('#frame').evaluate((el) => el.classList.remove('closed'));
  await expect(sidebarPin).toBeVisible();

  // An element removed from the page: no floating pin.
  await page.locator('#mover').evaluate((el) => el.remove());
  await expect(moverPin).toBeHidden();
  await expect(page.locator('agent-feedback-pins .panel')).toContainText('Mover comment');
});

test('pins for comments on the same element fan out instead of stacking', async ({ page }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ json: { version: '0.0.0' } }));
  await page.goto(`${base}/`);
  for (const text of ['First', 'Second', 'Third']) await comment(page, '#mover', text);
  await feedbackButton(page).click();
  // Let it finish loading its comments (it re-renders the pins then).
  await page.waitForLoadState('networkidle');
  const boxes = [];
  for (const n of ['#1', '#2', '#3']) {
    const pin = page.locator('agent-feedback-pins .pin', { hasText: n });
    await expect(pin).toBeVisible();
    boxes.push(await pin.boundingBox());
  }
  // Same row, #1 at the corner, each later one to the left of the one before, none overlapping.
  for (const [i, b] of boxes.entries()) {
    expect(Math.abs(b.y - boxes[0].y)).toBeLessThan(1);
    if (i) expect(b.x + b.width).toBeLessThanOrEqual(boxes[i - 1].x);
  }
  const r = await page.locator('#mover').boundingBox();
  expect(Math.abs(boxes[0].x - (r.x + r.width - 12))).toBeLessThan(1);
});

test('the panel and the comment box drag by the strip along their top edge, not their headers', async ({ page }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ json: { version: '0.0.0' } }));
  await page.goto(`${base}/`);
  await feedbackButton(page).click();
  const panel = page.locator('agent-feedback-pins .panel');
  const title = panel.locator('.toggle');
  // Let it finish loading its comments (it re-renders then).
  await page.waitForLoadState('networkidle');
  const drag = async (locator, dx, dy) => {
    const g = await locator.boundingBox();
    await page.mouse.move(g.x + 60, g.y + g.height / 2);
    await page.mouse.down();
    await page.mouse.move(g.x + 60 + dx, g.y + g.height / 2 + dy, { steps: 8 });
    await page.mouse.up();
  };
  const before = await panel.boundingBox();
  // Dragging the "Feedback mode" title does nothing.
  await drag(title, -200, -100);
  expect(await panel.boundingBox()).toEqual(before);
  // ...and letting go over the page doesn't start a comment there.
  await expect(page.locator('agent-feedback-pins .editor')).toHaveCount(0);
  await expect(panel).not.toHaveClass(/collapsed/);
  // The strip along the top edge moves it.
  await drag(panel.locator('.grip'), -320, -200);
  const after = await panel.boundingBox();
  expect(Math.abs(after.x - (before.x - 320))).toBeLessThan(2);
  expect(Math.abs(after.y - (before.y - 200))).toBeLessThan(2);
  // It keeps its new place when it re-renders.
  await page.getByRole('button', { name: /^This page/ }).click();
  const kept = await panel.boundingBox();
  expect(Math.abs(kept.x - after.x)).toBeLessThan(2);
  // A click on the title still collapses it, and the collapsed panel has a strip too.
  await title.click();
  await expect(panel).toHaveClass(/collapsed/);
  await expect(panel.locator('.grip')).toBeVisible();
  await title.click();

  // The comment box: its "New comment" header doesn't drag, its top strip does.
  await page.locator('#mover').click();
  const editor = page.locator('agent-feedback-pins .editor');
  const e = await editor.boundingBox();
  await drag(editor.locator('.eyebrow'), -250, 120);
  expect(await editor.boundingBox()).toEqual(e);
  await drag(editor.locator('.grip'), -250, 120);
  const moved = await editor.boundingBox();
  expect(Math.abs(moved.x - (e.x - 250))).toBeLessThan(2);
  expect(Math.abs(moved.y - (e.y + 120))).toBeLessThan(2);
  await expect(editor.locator('textarea')).toBeVisible();
});
