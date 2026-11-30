import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createPortReservation } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { GlideServer } from '../dist/index.js';
import { glideSourceStamping } from '../dist/vite-plugin.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'glide-inspector-')));
const filename = join(root, 'App.tsx');
const stylesheet = join(root, 'fixture.css');
const original = `import './fixture.css';
function h(tag, attrs, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (name === 'style') Object.assign(element.style, value);
    else element.setAttribute(name === 'className' ? 'class' : name, value);
  }
  element.append(...children);
  return element;
}

document.body.append(<h1 style={{ display: 'flex', flexDirection: 'row', width: '160px', height: '80px', justifyContent: 'start', alignItems: 'start' }}>Fixture</h1>);
`;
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
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head></head><body><script type="module" src="/App.tsx"></script></body></html>');
  await writeFile(filename, original);
  await writeFile(stylesheet, '/* Acceptance fixture */\n');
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
  const frame = page.frameLocator('iframe[title="App preview"]');
  const heading = frame.getByRole('heading', { name: 'Fixture', exact: true });
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const lock = page.getByRole('button', { name: 'Constrain proportions', exact: true });

  await heading.click();
  await lock.click();
  assert.equal(await lock.getAttribute('aria-pressed'), 'true');
  const width = page.getByRole('textbox', { name: 'Width', exact: true });
  await width.fill('240');
  await width.press('Enter');
  await heading.and(frame.locator('h1[class]:not([style*="width"]):not([style*="height"])')).waitFor();
  assert.deepEqual(await heading.evaluate(el => [getComputedStyle(el).width, getComputedStyle(el).height]), ['240px', '120px']);
  const resized = await readFile(stylesheet, 'utf8');
  assert.match(resized, /width:\s*240px/);
  assert.match(resized, /height:\s*120px/);
  await undo.click();
  await frame.locator('h1[style*="width: 160px"][style*="height: 80px"]').waitFor();
  assert.equal(await readFile(filename, 'utf8'), original);

  await heading.click();
  const direction = page.getByRole('group', { name: 'Direction', exact: true });
  await direction.getByRole('button', { name: 'Horizontal', pressed: true }).waitFor();
  const alignment = page.getByRole('group', { name: 'Alignment', exact: true });
  const topLeft = alignment.getByRole('button', { name: 'Top left', exact: true });
  await topLeft.focus();
  await topLeft.press('ArrowRight');
  const topCenter = alignment.getByRole('button', { name: 'Top center', exact: true });
  assert.equal(await topCenter.evaluate(button => button === document.activeElement), true);
  await topCenter.press('ArrowDown');
  const middleCenter = alignment.getByRole('button', { name: 'Middle center', exact: true });
  assert.equal(await middleCenter.evaluate(button => button === document.activeElement), true);
  await middleCenter.press('Enter');
  await heading.and(frame.locator('h1[class]:not([style*="justify-content"]):not([style*="align-items"])')).waitFor();
  assert.deepEqual(await heading.evaluate(el => [getComputedStyle(el).justifyContent, getComputedStyle(el).alignItems]), ['center', 'center']);
  const aligned = await readFile(stylesheet, 'utf8');
  assert.match(aligned, /justify-content:\s*center/);
  assert.match(aligned, /align-items:\s*center/);
  await undo.click();
  await frame.locator('h1[style*="justify-content: start"][style*="align-items: start"]').waitFor();
  assert.equal(await readFile(filename, 'utf8'), original);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: locked proportions and keyboard alignment each write two declarations and revert with one Undo');
} finally {
  await browser?.close();
  await glide?.stop();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
}
