import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createPortReservation } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { GlideServer } from '../dist/index.js';
import { glideSourceStamping } from '../dist/vite-plugin.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'glide-structure-')));
const filename = join(root, 'App.tsx');
const stylesheet = join(root, 'fixture.css');
const original = `import './fixture.css';
function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes || {})) {
    if (name === "style") Object.assign(element.style, value);
    else element.setAttribute(name === 'className' ? 'class' : name, value);
  }
  element.append(...children);
  return element;
}

document.body.append(
  <main style={{ position: "relative", minHeight: "550px" }}>
    <section><span>A</span><span>B</span></section>
    <aside><div><strong>Grouped child</strong></div></aside>
    <article style={{ minHeight: "200px", display: "flex" }} />
  </main>
);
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

async function boundsOf(locator) {
  const deadline = Date.now() + 5000;
  do {
    await locator.waitFor();
    const bounds = await locator.boundingBox();
    if (bounds) return bounds;
  } while (Date.now() < deadline);
  throw new Error('The preview did not settle on a visible drawing target.');
}

async function waitForSource(matches, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (matches(await readFile(filename, 'utf8'))) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`Source did not reflect ${description}`);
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
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const menu = page.getByRole('menu', { name: 'Layer actions' });
  const a = frame.getByText('A', { exact: true });
  const b = frame.getByText('B', { exact: true });
  const selected = '[data-glide-selected]';
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

  async function assertSelected(selector) {
    await frame.locator(selector).and(frame.locator(selected)).waitFor();
  }

  // Shortcuts act once the selected layer's source mapping has loaded, as in the panel.
  async function sourceReady(target) {
    await target.and(frame.locator(selected)).waitFor();
    // The preview marks the element first; the editor's selection follows by message.
    const source = await target.getAttribute('data-gl-source');
    await page.waitForFunction(value => document.querySelector('.selection-source')?.getAttribute('title')?.startsWith(value), source);
    await page.getByText('Loading source mapping…').waitFor({ state: 'detached' });
  }

  async function undoOnce() {
    await undo.click();
    await waitForSource(code => code === original, 'one Undo');
    // The preview re-renders after the file reverts: wait for extra nodes to leave first.
    await frame.locator('section > span:nth-child(3)').waitFor({ state: 'detached' });
    await frame.locator('section > span + span').waitFor();
    await frame.locator('aside > div > strong').waitFor();
    await frame.locator('article > *').waitFor({ state: 'detached' });
  }

  await a.click();
  await sourceReady(a);
  // Any open modal owns the keyboard: Backspace must not delete the layer selected behind it.
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'acceptance-modal';
    dialog.innerHTML = '<button type="button">Close</button>';
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.keyboard.press('Backspace');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(await readFile(filename, 'utf8'), original);
  await page.evaluate(() => document.getElementById('acceptance-modal').remove());
  await sourceReady(a);
  await page.keyboard.press('Delete');
  await waitForSource(code => !code.includes('>A</span>'), 'Delete shortcut');
  await a.waitFor({ state: 'detached' });
  await assertSelected('section > span');
  assert.equal(await frame.locator(selected).textContent(), 'B');
  await undoOnce();

  await a.click({ button: 'right' });
  const duplicate = menu.getByRole('menuitem', { name: 'Duplicate', exact: true });
  await duplicate.click();
  await waitForSource(code => (code.match(/>A<\/span>/g) || []).length === 2, 'Duplicate menu action');
  await assertSelected('section > span:nth-child(2)');
  await undoOnce();

  await a.click();
  await sourceReady(a);
  await b.click({ modifiers: ['Shift'] });
  await page.getByText('2 layers selected').waitFor();
  await page.keyboard.press(`${mod}+g`);
  await waitForSource(code => /<section>\s*<div>\s*<span>A<\/span>\s*<span>B<\/span>/.test(code), 'Group shortcut');
  await assertSelected('section > div');
  await undoOnce();

  const plainGroup = frame.locator('aside > div');
  await plainGroup.click({ position: { x: 220, y: 5 } });
  await sourceReady(plainGroup);
  await page.keyboard.press(`${mod}+Shift+g`);
  await waitForSource(code => /<aside>\s*<strong>Grouped child<\/strong>/.test(code), 'Ungroup shortcut');
  await assertSelected('aside > strong');
  await undoOnce();

  await a.click();
  await sourceReady(a);
  await page.keyboard.press(`${mod}+c`);
  assert.equal(await readFile(filename, 'utf8'), original);
  assert.equal(await undo.isEnabled(), false);
  await frame.locator('article').click();
  await sourceReady(frame.locator('article'));
  await page.keyboard.press(`${mod}+v`);
  await waitForSource(code => /<article[^>]*>\s*<span>A<\/span>/.test(code), 'Copy and Paste shortcuts');
  await assertSelected('article > span');
  await undoOnce();

  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  const insert = page.getByLabel('Place rectangle on canvas', { exact: true });
  await insert.waitFor();
  await page.keyboard.press('Escape');
  await insert.waitFor({ state: 'detached' });
  assert.equal(await readFile(filename, 'utf8'), original);

  await page.keyboard.press('r');
  await insert.waitFor();
  const bounds = await frame.locator('article').boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + 8, bounds.y + 8);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 68, bounds.y + 48, { steps: 3 });
  await page.mouse.up();
  await waitForSource(code => /<article[^>]*>\s*<div className="[^"]+"/.test(code), 'rectangle insert');
  await assertSelected('article > div');
  await insert.waitFor({ state: 'detached' });
  assert.equal(await frame.locator('article > div').evaluate(element => element.style.position), '');
  await undoOnce();
  // The selected layer's handles reach over its small neighbour: a right-click there targets the neighbour.
  await a.click();
  await sourceReady(a);
  const neighbour = await b.boundingBox();
  assert.ok(neighbour);
  const target = { x: neighbour.x + neighbour.width / 2, y: neighbour.y + neighbour.height / 2 };
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, target), 'glide-canvas-resize-handle');
  await page.mouse.click(target.x, target.y, { button: 'right' });
  await sourceReady(b);
  await menu.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await waitForSource(code => code.includes('<section><span>A</span></section>'), 'Delete from the neighbour menu');
  await undoOnce();

  // A frame drawn in a flex container stays in flow. A layer drawn inside it nests in the frame
  // and makes that frame its containing block in the same write.
  async function drag(from, to) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 3 });
    await page.mouse.up();
  }
  // Place a new frame immediately after Undo.
  await page.getByRole('button', { name: 'Frame', exact: true }).click();
  await page.getByLabel('Place frame on canvas', { exact: true }).waitFor();
  const flexBox = await boundsOf(frame.locator('article'));
  await drag({ x: flexBox.x + 10, y: flexBox.y + 10 }, { x: flexBox.x + 160, y: flexBox.y + 110 });
  await waitForSource(code => /<article[^>]*>\s*<div className="[^"]+"/.test(code), 'frame insert');
  const drawnFrame = frame.locator('article > div');
  await assertSelected('article > div');
  await sourceReady(drawnFrame);
  assert.match(await readFile(stylesheet, 'utf8'), /background-color:\s*transparent/);
  assert.equal(await drawnFrame.getAttribute('style'), null);
  const afterFrame = await readFile(filename, 'utf8');
  const frameBox = await boundsOf(drawnFrame);
  await drawnFrame.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const cover = document.createElement('div');
    Object.assign(cover.style, {
      position: 'fixed', zIndex: '999999', left: `${rect.left}px`, top: `${rect.top}px`,
      width: `${rect.width}px`, height: `${rect.height}px`,
    });
    document.body.append(cover);
    if (document.elementFromPoint(rect.left + 1, rect.top + 1) !== cover) throw new Error('Expected the overlay to cover the frame');
  });
  await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  await page.getByLabel('Place rectangle on canvas', { exact: true }).waitFor();
  await drag({ x: frameBox.x + 20, y: frameBox.y + 20 }, { x: frameBox.x + 70, y: frameBox.y + 60 });
  await waitForSource(code => /<article[^>]*>\s*<div className="[^"]+">\s*<div className="[^"]+"/.test(code), 'rectangle inside the frame');
  await assertSelected('article > div > div');
  const nested = frame.locator('article > div > div');
  assert.equal(await nested.getAttribute('style'), null);
  assert.equal(await nested.evaluate(element => element.offsetParent === element.parentElement), true);
  assert.equal(await nested.evaluate(element => getComputedStyle(element).position), 'absolute');
  const nestedBox = await boundsOf(nested);
  assert.ok(nestedBox && Math.abs(nestedBox.x - frameBox.x - 20) <= 2
    && Math.abs(nestedBox.y - frameBox.y - 20) <= 2, 'The nested rectangle retains its drawn position');
  await undo.click();
  await waitForSource(code => code === afterFrame, 'one Undo of the nested insert');
  await frame.locator('article > div > div').waitFor({ state: 'detached' });
  await drawnFrame.click({ position: { x: 10, y: 10 } });
  await sourceReady(drawnFrame);
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.getByLabel('Place text on canvas', { exact: true }).waitFor();
  const textBox = await drawnFrame.boundingBox();
  await drag({ x: textBox.x + 20, y: textBox.y + 20 }, { x: textBox.x + 70, y: textBox.y + 50 });
  await assertSelected('article > div > span');
  await waitForSource(code => /<span[^>]*>New text<\/span>/.test(code), 'text inside the frame');
  await undo.click();
  await waitForSource(code => code === afterFrame, 'one Undo of the text insert');
  await frame.locator('article > div > span').waitFor({ state: 'detached' });
  await undoOnce();

  // Layout and text elements change their tag from Properties; the writer refuses a tag their content cannot take.
  const tagField = page.getByRole('combobox', { name: 'HTML tag', exact: true });
  const asideLayer = page.getByRole('button', { name: 'aside', exact: true });
  await asideLayer.click();
  await sourceReady(frame.locator('aside'));
  await tagField.click();
  await page.getByRole('option', { name: 'p', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '<p> holds only text and inline elements' }).waitFor();
  assert.equal(await readFile(filename, 'utf8'), original);
  await plainGroup.click({ position: { x: 220, y: 5 } });
  await sourceReady(plainGroup);
  await tagField.click();
  await page.getByRole('option', { name: 'section', exact: true }).click();
  await waitForSource(code => code.includes('<aside><section><strong>Grouped child</strong></section></aside>'), 'tag change');
  await assertSelected('aside > section');
  await undo.click();
  await waitForSource(code => code === original, 'one Undo of the tag change');
  await frame.locator('aside > div > strong').waitFor();
  assert.deepEqual(pageErrors, []);
  console.log('PASS: structural actions, nested frame insert, HTML tag changes and one-step source Undo');
} finally {
  await browser?.close();
  await glide?.stop();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
}
