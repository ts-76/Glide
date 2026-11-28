import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createPortReservation } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { GlideServer } from '../dist/index.js';
import { glideSourceStamping } from '../dist/vite-plugin.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'glide-navigation-')));
let vite;
let glide;
let browser;

async function reservePort() {
  const reservation = createPortReservation();
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

try {
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head></head><body tabindex="-1"><script type="module" src="/App.tsx"></script></body></html>');
  await writeFile(join(root, 'App.tsx'), `
function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes || {})) element.setAttribute(name, value);
  element.append(...children);
  return element;
}
document.body.append(<main style="min-height:2400px">
  <h1 style="width:220px">Fixture heading</h1>
  <h2 style="margin-left:430px;width:200px">Second fixture</h2>
</main>);
`);
  vite = await createViteServer({
    root, configFile: false, esbuild: { jsxFactory: 'h' },
    plugins: [glideSourceStamping({ editor: false })],
    server: { host: '127.0.0.1', port: 0, watch: { usePolling: true } },
  });
  await vite.listen();
  const port = await reservePort();
  glide = new GlideServer(port, vite.httpServer.address().port, undefined, root);
  await glide.start();

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`);
  const iframe = page.locator('iframe[title="App preview"]');
  const frame = iframe.contentFrame();
  const heading = frame.getByRole('heading', { name: 'Fixture heading' });
  const select = page.getByRole('button', { name: 'Select', exact: true });
  const hand = page.getByRole('button', { name: 'Hand tool', exact: true });
  const preview = page.getByRole('button', { name: 'Preview', exact: true });
  const zoom = page.locator('output[aria-label="Zoom"]');
  const scene = page.locator('.canvas-scroll');
  await heading.waitFor();
  await page.waitForFunction(() => !document.querySelector('.canvas-loading') && document.querySelector('.canvas-scroll').scrollLeft > 0);
  const fitted = await zoom.textContent();

  async function readZoom() {
    return Number((await zoom.textContent()).replace('%', '')) / 100;
  }

  async function target() {
    return scene.evaluate(area => {
      const bounds = area.getBoundingClientRect();
      const artboard = area.querySelector('iframe').getBoundingClientRect();
      return {
        x: (Math.max(bounds.left, artboard.left) + Math.min(bounds.right, artboard.right)) / 2,
        y: (Math.max(bounds.top, artboard.top) + Math.min(bounds.bottom, artboard.bottom)) / 2,
      };
    });
  }

  async function anchor(point) {
    return iframe.evaluate((element, { x, y }) => {
      const rect = element.getBoundingClientRect();
      const scale = rect.width / element.offsetWidth;
      return { x: (x - rect.left) / scale, y: (y - rect.top) / scale };
    }, point);
  }

  async function assertAnchor(before, point) {
    const after = await anchor(point);
    assert.ok(Math.abs(before.x - after.x) < 3 && Math.abs(before.y - after.y) < 3,
      `Anchor shifted from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
  }

  const body = frame.locator('body');
  async function waitForPageScroll(prior) {
    await body.evaluate((body, prior) => new Promise((resolve, reject) => {
      const deadline = performance.now() + 5000;
      function check() {
        if (body.ownerDocument.defaultView.scrollY > prior) return resolve();
        if (performance.now() > deadline) return reject(new Error('Preview wheel did not scroll the page'));
        requestAnimationFrame(check);
      }
      check();
    }), prior);
  }

  async function focusFrame() {
    await body.evaluate(body => body.focus({ preventScroll: true }));
    assert.equal(await iframe.evaluate(element => element.ownerDocument.activeElement === element), true);
  }

  async function waitForPressed(button) {
    await button.and(page.locator('[aria-pressed="true"]')).waitFor();
  }

  const point = await target();
  const scrollBeforeWheel = await scene.evaluate(area => area.scrollTop);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, 125);
  await waitForPageScroll(0);
  assert.equal(await scene.evaluate(area => area.scrollTop), scrollBeforeWheel);
  assert.equal(await zoom.textContent(), fitted);
  await body.evaluate(body => body.ownerDocument.defaultView.scrollTo(0, 0));

  const beforeWheel = await readZoom();
  const wheelAnchor = await anchor(point);
  await page.keyboard.down('Meta');
  await page.mouse.wheel(0, -220);
  await page.keyboard.up('Meta');
  await page.waitForFunction(prior => parseFloat(document.querySelector('output[aria-label="Zoom"]').textContent) > prior * 100, beforeWheel);
  await assertAnchor(wheelAnchor, point);

  // Chromium represents a trackpad pinch as a Ctrl-modified wheel event.
  const pinchPoint = await target();
  const pinchAnchor = await anchor(pinchPoint);
  const beforePinch = await zoom.textContent();
  await body.evaluate((body, position) => body.dispatchEvent(new WheelEvent('wheel', {
    bubbles: true, cancelable: true, ctrlKey: true, deltaY: 80, clientX: position.x, clientY: position.y,
  })), pinchAnchor);
  await page.waitForFunction(prior => document.querySelector('output[aria-label="Zoom"]').textContent !== prior, beforePinch);
  await assertAnchor(pinchAnchor, pinchPoint);

  async function assertDragPans() {
    const pointer = await target();
    const before = await scene.evaluate(area => area.scrollLeft);
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.down();
    await page.waitForFunction(() => document.querySelector('.canvas-scroll').dataset.panning === 'true');
    await page.mouse.move(pointer.x - 65, pointer.y - 45, { steps: 4 });
    await page.mouse.up();
    assert.ok((await scene.evaluate(area => area.scrollLeft)) > before + 55);
  }

  await focusFrame();
  await page.keyboard.down('Space');
  await page.waitForFunction(() => document.querySelector('.canvas-scroll').dataset.pan === 'true');
  await assertDragPans();
  await page.keyboard.up('Space');
  await page.waitForFunction(() => document.querySelector('.canvas-scroll').dataset.pan === 'false');
  await page.keyboard.press('h');
  await waitForPressed(hand);
  await assertDragPans();
  await page.keyboard.press('v');
  await waitForPressed(select);

  await focusFrame();
  await page.keyboard.press('Shift+Digit0');
  await page.waitForFunction(() => document.querySelector('output[aria-label="Zoom"]').textContent === '100%');
  await page.keyboard.press('Control+Equal');
  await page.waitForFunction(() => document.querySelector('output[aria-label="Zoom"]').textContent === '110%');
  await page.keyboard.press('Control+Minus');
  await page.waitForFunction(() => document.querySelector('output[aria-label="Zoom"]').textContent === '100%');
  await page.keyboard.press('Shift+Digit1');
  await page.waitForFunction(expected => document.querySelector('output[aria-label="Zoom"]').textContent === expected, fitted);
  await heading.click();
  await page.waitForFunction(() => document.querySelector('.layer-select[data-primary="true"]'));
  await focusFrame();
  await page.keyboard.press('Shift+Digit2');
  await page.waitForFunction(() => parseFloat(document.querySelector('output[aria-label="Zoom"]').textContent) > 100);
  const selectionBounds = await heading.boundingBox();
  const visible = await scene.boundingBox();
  assert.ok(Math.abs(selectionBounds.x + selectionBounds.width / 2 - (visible.x + visible.width / 2)) < 4);

  // The page scrolls ahead of the editor. While it scrolls, the page outlines the selection and the
  // editor hides its chrome, which would trail the content; the chrome returns where the element settles.
  const chrome = page.locator('.glide-canvas-resize');
  const scrolling = body.evaluate(body => new Promise(resolve => {
    const view = body.ownerDocument.defaultView;
    let steps = 0;
    const step = () => { view.scrollBy(0, 12); if (++steps < 20) view.requestAnimationFrame(step); else resolve(); };
    view.requestAnimationFrame(step);
  }));
  await page.waitForFunction(() => document.querySelector('.glide-canvas-resize')?.dataset.scrolling === 'true');
  assert.equal(await heading.evaluate(element => getComputedStyle(element).outlineStyle), 'solid');
  await scrolling;
  await page.waitForFunction(() => document.querySelector('.glide-canvas-resize')?.dataset.scrolling === 'false');
  const settled = await chrome.boundingBox();
  const element = await heading.boundingBox();
  assert.ok(Math.abs(settled.x - element.x) < 1 && Math.abs(settled.y - element.y) < 1,
    `selection chrome ${JSON.stringify(settled)} must match the element ${JSON.stringify(element)}`);
  assert.equal(await heading.evaluate(element => getComputedStyle(element).outlineStyle), 'none');

  const search = page.getByRole('searchbox', { name: 'Filter layers' });
  await search.fill('fixture');
  const beforeTyping = await zoom.textContent();
  await search.press('Shift+Digit0');
  assert.equal(await zoom.textContent(), beforeTyping);
  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await preview.click();
  const previewPoint = await target();
  const beforePreview = await zoom.textContent();
  const beforePreviewScroll = await body.evaluate(body => body.ownerDocument.defaultView.scrollY);
  await page.mouse.move(previewPoint.x, previewPoint.y);
  await page.mouse.wheel(0, 240);
  await waitForPageScroll(beforePreviewScroll);
  assert.equal(await zoom.textContent(), beforePreview);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: Select and Preview scrolling, cursor-anchored zoom, Space and Hand pan, zoom shortcuts, and input guard');
} finally {
  await browser?.close();
  await glide?.stop();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
}
