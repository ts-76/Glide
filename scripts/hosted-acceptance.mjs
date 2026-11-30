// Real-browser check of the editor hosted by the Vite dev server: the editor and the app have
// different origins, edits still work, and app scripts cannot reach the editor. Run after npm run build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const repo = fileURLToPath(new URL('../', import.meta.url));
const requireRepo = createRequire(path.join(repo, 'package.json'));
const { chromium } = requireRepo('playwright');
const { createServer } = await import(pathToFileURL(requireRepo.resolve('vite')));
const { glideSourceStamping } = await import(pathToFileURL(path.join(repo, 'dist/vite-plugin.js')));

const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'glide-hosted-check-')));
fs.writeFileSync(path.join(project, 'index.html'), '<html><head></head><body><script type="module" src="/App.tsx"></script></body></html>');
fs.writeFileSync(path.join(project, 'App.tsx'), `import './responsive.css';
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'style') Object.assign(el.style, value);
    else el.setAttribute(key === 'className' ? 'class' : key, value);
  }
  el.append(...children.flat().filter(child => child !== false && child !== null)); return el;
}
document.body.append(<button style={{ width: '160px', height: '60px' }}>Hosted button</button>);
document.body.append(<span>Hosted note</span>);
document.body.append(<ol>{['First hosted item', 'Second hosted item', 'Third hosted item'].map(label => <li>{label}</li>)}</ol>);
document.body.append(<button className="responsive">Responsive button</button>);
document.body.append(<button className="conflict-a conflict-b">Overlapping rules</button>);
document.body.append(<div className="size-parent"><button className="size-modes">Responsive size modes</button></div>);
document.body.append(<button className="inline-conflict" style={{ width: '140px', height: '30px', margin: '4px' }}>Inline priority</button>);
document.body.append(<button className="media-only" style={{ width: '160px' }}>Media-only base</button>);
document.body.append(<button style={{ height: '44px', padding: '8px' }}>No class base</button>);
globalThis.h = h;
import('./Panel.tsx');
`);
fs.writeFileSync(path.join(project, 'responsive.css'), `
.responsive { width: 220px; height: 48px; }
.inline-conflict { width: 120px; }
.size-parent { color: rgb(16, 32, 48); }
.size-modes { width: fit-content; height: 48px; font-size: 19px; color: rgb(8, 10, 12); }
@media (max-width: 780px) {
  .responsive { width: 160px; }
  .size-modes { margin-left: 12px; color: inherit; }
}
@media (width <= 600px) {
  .responsive { width: 120px; height: 36px; }
  .size-modes { margin-left: 18px; }
  .inline-conflict { width: 100px; height: 40px !important; margin-left: 10px; }
  .media-only { width: 80px; }
  .conflict-a { width: 90px; }
  .conflict-b { width: 100px; }
}
@media (min-width: 1200px), (orientation: portrait) {
  .responsive { color: red; }
}
`);
// A second file that is never selected: drawing into it needs a digest the editor has not loaded.
fs.writeFileSync(path.join(project, 'Panel.tsx'), `document.body.append(<main style={{ position: 'relative', width: '600px', height: '300px', marginTop: '40px' }}><input /></main>);
`);
fs.writeFileSync(path.join(project, 'glide.config.json'), JSON.stringify({ defaultViewport: { width: 800, height: 600 } }));
const read = (file = 'App.tsx') => fs.readFileSync(path.join(project, file), 'utf8');
async function waitForSource(predicate, what, file) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (predicate(read(file))) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('Timed out waiting for: ' + what);
}

let vite, browser;
try {
  vite = await createServer({ root: project, configFile: false, logLevel: 'silent', esbuild: { jsxFactory: 'h' },
    plugins: [glideSourceStamping()], server: { host: '127.0.0.1', port: 0, watch: { usePolling: true } } });
  await vite.listen();
  const port = vite.httpServer.address().port;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // Opened by name, the editor moves to the loopback IP; the preview stays on "localhost".
  const preview = page.locator('iframe[title="App preview"]');
  for (let attempt = 0; attempt < 20; attempt++) {
    await page.goto(`http://localhost:${port}/__glide/`);
    if (page.url().includes('/__glide/') && await preview.count()) break;
    await new Promise(r => setTimeout(r, 250));
  }
  assert.equal(new URL(page.url()).origin, `http://127.0.0.1:${port}`);
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  const frame = page.frameLocator('iframe[title="App preview"]');
  await frame.locator('main').waitFor();
  assert.equal(new URL(await preview.getAttribute('src'), page.url()).origin, `http://localhost:${port}`);
  assert.equal(await preview.evaluate(element => { try { return !!element.contentDocument; } catch { return false; } }), false,
    'the editor must not be able to read the preview document either: the origins differ');
  console.log('PASS: editor on 127.0.0.1, preview on localhost');

  // Drawing asks the page for the container through the bridge.
  await page.keyboard.press('r');
  await page.getByLabel('Place rectangle on canvas', { exact: true }).waitFor();
  const box = await frame.locator('main').boundingBox();
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + 120, { steps: 6 });
  await page.mouse.up();
  await waitForSource(code => (code.match(/<div/g) || []).length >= 1, 'drawn rectangle', 'Panel.tsx');
  console.log('PASS: draw a shape through the bridge query, into a file that was never selected');
  // The preview reloads for the changed file; the next step runs a script in it.
  await frame.locator('main div').waitFor();

  // A script in the app cannot reach the editor or its token.
  const appFrame = page.frames().find(item => item.url().startsWith(`http://localhost:${port}/`));
  const attack = await appFrame.evaluate(async port => {
    const result = {};
    try { result.parentDocument = !!window.parent.document; } catch { result.parentDocument = false; }
    const body = async url => { try { return await (await fetch(url)).text(); } catch { return null; } };
    result.ownOrigin = await body('/__glide/');
    result.editorOrigin = await body(`http://127.0.0.1:${port}/__glide/`);
    const socket = url => new Promise(resolve => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve('open'); ws.onerror = () => resolve('refused'); ws.onclose = () => resolve('refused');
    });
    result.socketEditorHost = await socket(`ws://127.0.0.1:${port}/__glide/ws`);
    result.socketAppHost = await socket(`ws://localhost:${port}/__glide/ws`);
    return result;
  }, port);
  assert.deepEqual(attack, { parentDocument: false, ownOrigin: null, editorOrigin: null, socketEditorHost: 'refused', socketAppHost: 'refused' });
  console.log('PASS: app scripts cannot read the editor page, fetch the token, or open the editor socket');

  await page.goto(`http://localhost:${port}/__glide/`);
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  assert.equal(new URL(page.url()).origin, `http://127.0.0.1:${port}`);
  const reactPreview = page.locator('iframe[title="App preview"]');
  assert.equal(new URL(await reactPreview.getAttribute('src')).origin, `http://localhost:${port}`);
  const reactItems = page.frameLocator('iframe[title="App preview"]').locator('ol > li');
  const second = page.getByRole('button', { name: 'Second hosted item', exact: true });
  const third = page.getByRole('button', { name: 'Third hosted item', exact: true });
  await reactItems.nth(1).hover();
  await second.locator('..').and(page.locator('[data-hovered="true"]')).waitFor();
  await reactItems.nth(1).click();
  await page.getByRole('button', { name: 'Second hosted item', exact: true, pressed: true }).waitFor();
  await page.getByText('3 layers share this source.', { exact: false }).waitFor();
  await third.click();
  await reactItems.nth(2).and(page.locator('[data-glide-selected]')).waitFor();
  assert.equal(await reactItems.nth(1).getAttribute('data-glide-selected'), null);
  console.log('PASS: React editor hosted redirect, separate preview origin, and independent repeated layers');

  const workbenchFrame = page.frameLocator('iframe[title="App preview"]');
  const workbenchButton = workbenchFrame.getByRole('button', { name: 'Hosted button', exact: true });
  await workbenchButton.click();
  await workbenchButton.and(workbenchFrame.locator('[data-glide-workbench-draggable]')).waitFor();
  const dragBox = await workbenchButton.boundingBox();
  const beforeMove = read();
  assert.ok(dragBox);
  await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dragBox.x + dragBox.width / 2 + 44, dragBox.y + dragBox.height / 2, { steps: 6 });
  await workbenchButton.and(workbenchFrame.locator('[style*="translate:"]')).waitFor();
  assert.equal(read(), beforeMove);
  await page.mouse.up();
  await waitForSource(css => css.includes('translate:'), 'workbench body drag', 'responsive.css');
  console.log('PASS: React workbench drags the selected element across origins through the hosted bridge');

  const responsiveButton = workbenchFrame.getByRole('button', { name: 'Responsive button', exact: true });
  const source = page.getByRole('combobox', { name: 'Edit styles in' });
  const viewport = page.getByRole('combobox', { name: 'Viewport', exact: true });
  const east = page.getByRole('button', { name: 'Resize from the right edge' });
  const moved = page.getByRole('button', { name: 'Move layer', exact: true });
  const appBefore = read();
  const cssBefore = read('responsive.css');
  const dimensions = (element) => [getComputedStyle(element).width, getComputedStyle(element).height];
  const expectTarget = label => source.filter({ hasText: label }).waitFor();
  async function setViewport(label) {
    await viewport.click();
    await page.getByRole('option', { name: label, exact: true }).click();
  }
  await responsiveButton.click();
  await expectTarget('Auto · .responsive · Base');
  assert.deepEqual(await responsiveButton.evaluate(dimensions), ['220px', '48px']);
  await setViewport('Tablet');
  await expectTarget('Auto · .responsive · (max-width: 780px)');
  assert.deepEqual(await responsiveButton.evaluate(dimensions), ['160px', '48px']);
  await setViewport('Custom');
  const width = page.getByRole('textbox', { name: 'Viewport width', exact: true });
  await width.fill('600');
  await width.press('Enter');
  await expectTarget('Auto · .responsive · (width <= 600px)');
  await width.fill('601');
  await width.press('Enter');
  await expectTarget('Auto · .responsive · (max-width: 780px)');
  await setViewport('Mobile');
  await expectTarget('Auto · .responsive · (width <= 600px)');
  assert.deepEqual(await responsiveButton.evaluate(dimensions), ['120px', '36px']);

  await east.and(page.locator(':enabled')).waitFor();
  const handle = await east.boundingBox();
  const zoom = await reactPreview.evaluate(element => element.getBoundingClientRect().width / element.offsetWidth);
  const start = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 30 * zoom, start.y, { steps: 6 });
  await page.mouse.up();
  await waitForSource(css => css.includes('.responsive { width: 150px; height: 36px; }'), 'canvas resize in the mobile rule', 'responsive.css');
  const height = page.getByRole('textbox', { name: 'Height', exact: true });
  await height.and(page.locator(':enabled')).fill('42');
  await height.press('Enter');
  await waitForSource(css => css.includes('.responsive { width: 150px; height: 42px; }'), 'Properties writes to the same rule', 'responsive.css');
  await moved.and(page.locator(':enabled')).press('Shift+ArrowRight');
  await waitForSource(css => /width: 150px; height: 42px; translate: 10px/.test(css), 'canvas movement in the mobile rule', 'responsive.css');
  assert.equal(read(), appBefore);
  assert.match(read('responsive.css'), /\.responsive \{ width: 220px; height: 48px; \}/);
  assert.match(read('responsive.css'), /\.responsive \{ width: 160px; \}/);
  await setViewport('Desktop');
  await expectTarget('Auto · .responsive · Base');
  assert.deepEqual(await responsiveButton.evaluate(dimensions), ['220px', '48px']);
  await setViewport('Mobile');
  await expectTarget('Auto · .responsive · (width <= 600px)');
  assert.deepEqual(await responsiveButton.evaluate(dimensions), ['150px', '42px']);
  console.log('PASS: viewport scopes Properties, pointer resize and keyboard movement to the same CSS rule');

  const beforeDraft = read('responsive.css');
  const mode = page.getByLabel('Writeback mode');
  await mode.selectOption('staged');
  await east.and(page.locator(':enabled')).press('Shift+ArrowRight');
  assert.equal(read('responsive.css'), beforeDraft);
  await setViewport('Desktop');
  await expectTarget('Auto · .responsive · Base');
  await page.getByRole('button', { name: 'Review changes' }).click();
  const diff = page.getByRole('dialog', { name: 'Source changes' });
  await diff.getByText(/width: 160px; height: 42px;/).first().waitFor();
  await diff.getByRole('button', { name: 'Apply changes', exact: true }).click();
  await waitForSource(css => /width: 160px; height: 42px;/.test(css), 'staged mobile resize', 'responsive.css');
  await diff.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForSource(css => css === beforeDraft, 'Undo restores only the last CSS edit', 'responsive.css');
  await mode.selectOption('instant');
  console.log('PASS: staged canvas resize persists the scoped CSS and undoes it as one change');

  await setViewport('Mobile');
  await workbenchFrame.getByRole('button', { name: 'Overlapping rules', exact: true }).click();
  await expectTarget('Auto · New class in responsive.css');
  await source.click();
  await page.getByRole('option', { name: '.conflict-b · (width <= 600px) · responsive.css' }).click();
  await east.and(page.locator(':enabled')).press('Shift+ArrowRight');
  await waitForSource(css => css.includes('.conflict-b { width: 110px; }'), 'explicit choice for overlapping rules', 'responsive.css');
  await setViewport('Desktop');
  await expectTarget('.conflict-b · (width <= 600px)');
  assert.ok(!read('responsive.css').includes('.conflict-a { width: 110px; }'));
  assert.equal(read(), appBefore);
  assert.ok(read('responsive.css').includes('@media (min-width: 1200px), (orientation: portrait)'));
  assert.notEqual(read('responsive.css'), cssBefore);
  console.log('PASS: an explicit choice among competing selectors stays selected on resize');

  const sizeButton = workbenchFrame.getByRole('button', { name: 'Responsive size modes', exact: true });
  const widthMode = page.getByRole('combobox', { name: 'Width mode', exact: true });
  const heightMode = page.getByRole('combobox', { name: 'Height mode', exact: true });
  const properties = page.getByRole('complementary', { name: 'Properties panel' });
  async function expectValue(label, value) {
    await properties.getByRole('textbox', { name: label, exact: true })
      .and(page.locator(`input[value="${value}"]`)).waitFor();
  }
  await sizeButton.click();
  await expectTarget('Auto · .size-modes · Base');
  await widthMode.filter({ hasText: 'Hug' }).waitFor();
  await expectValue('Text color', 'rgb(8, 10, 12)');
  for (const [preset, rule, margin] of [
    ['Tablet', '(max-width: 780px)', '12px'],
    ['Mobile', '(width <= 600px)', '18px'],
  ]) {
    await setViewport(preset);
    await expectTarget(`Auto · .size-modes · ${rule}`);
    await widthMode.filter({ hasText: 'Hug' }).waitFor();
    await heightMode.filter({ hasText: 'Fixed' }).waitFor();
    await expectValue('Width', 'fit-content');
    await expectValue('Height', '48px');
    await expectValue('Font size', '19px');
    await expectValue('Text color', 'rgb(16, 32, 48)');
    await expectValue('Left margin', margin);
  }
  const beforeSizeMode = read('responsive.css');
  await widthMode.click();
  await page.getByRole('option', { name: 'Fill', exact: true }).click();
  await waitForSource(css => /\.size-modes \{ margin-left: 18px; width: (stretch|100%); \}/.test(css),
    'Mobile Fill in the matching CSS rule', 'responsive.css');
  await widthMode.filter({ hasText: 'Fill' }).waitFor();
  const mobileRule = '@media (width <= 600px)';
  assert.equal(read('responsive.css').split(mobileRule)[0], beforeSizeMode.split(mobileRule)[0]);
  assert.equal(read(), appBefore);
  await setViewport('Desktop');
  await expectTarget('Auto · .size-modes · Base');
  await widthMode.filter({ hasText: 'Hug' }).waitFor();
  console.log('PASS: Properties shows inherited values and the same sizing controls at every width');

  await setViewport('Mobile');
  const conflict = workbenchFrame.getByRole('button', { name: 'Inline priority', exact: true });
  await conflict.click();
  await expectTarget('Auto · .inline-conflict · (width <= 600px)');
  await expectValue('Width', '140px');
  await expectValue('Left margin', '4px');
  await expectValue('Height', '40px');
  const beforeConflict = read('responsive.css');
  const beforeConflictInline = read();
  const panelWidth = properties.getByRole('textbox', { name: 'Width', exact: true });
  const margin = properties.getByRole('textbox', { name: 'Left margin', exact: true });
  const conflictFrame = await (await conflict.elementHandle()).ownerFrame();
  await panelWidth.fill('150');
  await panelWidth.press('Enter');
  await waitForSource(css => /\.inline-conflict\s*\{[^}]*width: 150px/.test(css), 'Auto moves inline width into CSS', 'responsive.css');
  await conflictFrame.waitForFunction(() => {
    const element = document.querySelector('.inline-conflict');
    return element && getComputedStyle(element).width === '150px';
  });
  assert.doesNotMatch(read(), /width: '140px'/);
  const widthOnly = read();
  const widthOnlyCss = read('responsive.css');
  await margin.fill('20');
  await margin.press('Enter');
  await waitForSource(css => {
    const [base, mobile] = css.split('@media (width <= 600px)');
    return /\.inline-conflict\s*\{[^}]*width: 140px[^}]*margin: 4px/.test(base)
      && /\.inline-conflict\s*\{[^}]*width: 150px[^}]*margin-left: 20px/.test(mobile);
  }, 'Auto preserves inline width and margin in Base and writes only overrides in Mobile', 'responsive.css');
  await conflictFrame.waitForFunction(() => {
    const element = document.querySelector('.inline-conflict');
    if (!element) return false;
    const style = getComputedStyle(element);
    return [style.marginTop, style.marginRight, style.marginBottom, style.marginLeft].join(' ') === '4px 4px 4px 20px';
  });
  await setViewport('Desktop');
  await conflictFrame.waitForFunction(() => {
    const style = getComputedStyle(document.querySelector('.inline-conflict'));
    return style.width === '140px' && style.marginLeft === '4px';
  });
  await setViewport('Mobile');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await undo.click();
  await waitForSource(code => code === widthOnly && read('responsive.css') === widthOnlyCss, 'undo the inline margin migration');
  await undo.click();
  await waitForSource(code => code === beforeConflictInline && read('responsive.css') === beforeConflict, 'undo the inline width migration');
  await conflictFrame.waitForFunction(() => {
    const element = document.querySelector('.inline-conflict');
    return element && getComputedStyle(element).width === '140px';
  });
  await conflict.click();
  await expectValue('Width', '140px');
  await expectValue('Left margin', '4px');

  await source.click();
  await page.getByRole('option', { name: '.inline-conflict · (width <= 600px) · responsive.css', exact: true }).click();
  await east.and(page.locator(':enabled')).press('Shift+ArrowRight');
  await waitForSource(css => /\.inline-conflict\s*\{[^}]*width: 150px/.test(css), 'explicit CSS also moves an inline width', 'responsive.css');
  assert.doesNotMatch(read(), /width: '140px'/);
  await undo.click();
  await waitForSource(code => code === beforeConflictInline && read('responsive.css') === beforeConflict, 'undo the explicit migration');
  await conflict.click();
  await source.click();
  await page.getByRole('option', { name: 'Auto · .inline-conflict · (width <= 600px) · responsive.css', exact: true }).click();
  await height.fill('51');
  await height.press('Enter');
  await waitForSource(css => css.includes('height: 51px !important;'), 'edit an existing important declaration', 'responsive.css');
  await conflictFrame.waitForFunction(() => {
    const element = document.querySelector('.inline-conflict');
    return element && getComputedStyle(element).height === '51px';
  });
  assert.deepEqual(await conflict.evaluate(dimensions), ['140px', '51px']);
  assert.doesNotMatch(read(), /height: '30px'/);
  console.log('PASS: Auto and explicit CSS migrate inline values, preserve shorthand sides, and edit important rules');

  const beforeMoveInline = read();
  const beforeMoveCss = read('responsive.css');
  const migrate = page.getByRole('button', { name: 'Move inline styles…', exact: true });
  const migration = page.getByRole('dialog', { name: 'Move inline styles', exact: true });
  await conflict.click();
  async function reviewWidthMigration() {
    await migrate.click();
    await migration.getByRole('checkbox', { name: 'margin: 4px', exact: true }).uncheck();
    await migration.getByRole('button', { name: 'Review changes', exact: true }).click();
    await migration.getByLabel('Diff for App.tsx', { exact: true }).waitFor();
    await migration.getByLabel('Diff for responsive.css', { exact: true }).waitFor();
    assert.equal(read(), beforeMoveInline);
    assert.equal(read('responsive.css'), beforeMoveCss);
  }
  await reviewWidthMigration();
  await migration.getByRole('button', { name: 'Cancel', exact: true }).click();
  await migration.waitFor({ state: 'hidden' });
  assert.equal(read(), beforeMoveInline);
  assert.equal(read('responsive.css'), beforeMoveCss);
  await reviewWidthMigration();
  await migration.getByRole('button', { name: 'Apply migration', exact: true }).click();
  await migration.waitFor({ state: 'hidden' });
  await waitForSource(css => /\.inline-conflict\s*\{[^}]*width: 140px;/.test(css.split('@media (width <= 600px)')[0]),
    'migrated base width', 'responsive.css');
  await waitForSource(code => /className="inline-conflict" style=\{\{\s*margin: ['"]4px['"]/.test(code), 'remove only the selected inline width');
  await conflict.and(workbenchFrame.locator(':not([style*="width: 140px"])')).waitFor();
  assert.equal(await conflict.evaluate(element => getComputedStyle(element).width), '100px');
  await setViewport('Desktop');
  assert.equal(await conflict.evaluate(element => getComputedStyle(element).width), '140px');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForSource(code => code === beforeMoveInline && read('responsive.css') === beforeMoveCss, 'one Undo restores both files');
  await conflict.and(workbenchFrame.locator('[style*="width: 140px"]')).waitFor();
  console.log('PASS: reviewed inline migration, cancellation, responsive visibility and one-step undo');

  await setViewport('Mobile');
  const mediaOnly = workbenchFrame.getByRole('button', { name: 'Media-only base', exact: true });
  await page.getByRole('complementary', { name: 'Layers panel' }).getByRole('button', { name: 'Media-only base', exact: true }).click();
  await expectTarget('Auto · .media-only · (width <= 600px)');
  await migrate.click();
  await migration.getByRole('combobox', { name: 'Base CSS rule' }).filter({ hasText: 'New base CSS rule' }).waitFor();
  await migration.getByRole('combobox', { name: 'Class for new rule' }).filter({ hasText: 'Reuse .media-only' }).waitFor();
  await migration.getByRole('button', { name: 'Review changes', exact: true }).click();
  await migration.getByLabel('Diff for responsive.css', { exact: true }).waitFor();
  assert.equal(read('responsive.css'), beforeMoveCss);
  assert.equal(read(), beforeMoveInline);
  await migration.getByRole('button', { name: 'Apply migration', exact: true }).click();
  await migration.waitFor({ state: 'hidden' });
  await waitForSource(css => /\.media-only\s*\{\s*width: 160px;?\s*\}/.test(css.split(mobileRule)[0]),
    'new base width before the responsive rules', 'responsive.css');
  assert.ok(read().includes('<button className="media-only">Media-only base</button>'));
  await mediaOnly.and(workbenchFrame.locator(':not([style])')).waitFor();
  assert.equal(await mediaOnly.evaluate(element => getComputedStyle(element).width), '80px');
  await setViewport('Desktop');
  assert.equal(await mediaOnly.evaluate(element => getComputedStyle(element).width), '160px');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForSource(code => code === beforeMoveInline && read('responsive.css') === beforeMoveCss, 'undo creating a base rule');

  await page.reload();
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  const noClass = workbenchFrame.getByRole('button', { name: 'No class base', exact: true });
  await page.getByRole('complementary', { name: 'Layers panel' }).getByRole('button', { name: 'No class base', exact: true }).click();
  await migrate.click();
  await migration.getByRole('combobox', { name: 'Class for new rule' }).filter({ hasText: 'New class for this layer' }).waitFor();
  await migration.getByRole('button', { name: 'Review changes', exact: true }).click();
  await migration.getByLabel('Diff for App.tsx', { exact: true }).waitFor();
  await migration.getByRole('button', { name: 'Cancel', exact: true }).click();
  await migration.waitFor({ state: 'hidden' });
  assert.equal(read('responsive.css'), beforeMoveCss);
  assert.equal(read(), beforeMoveInline);
  await migrate.click();
  await migration.getByRole('button', { name: 'Review changes', exact: true }).click();
  await migration.getByRole('button', { name: 'Apply migration', exact: true }).click();
  await migration.waitFor({ state: 'hidden' });
  const generated = read().match(/className="(glide-layer-[a-f0-9]{12})">No class base/);
  assert.ok(generated, 'a dedicated JSX class replaces the inline style');
  assert.match(read('responsive.css'), new RegExp(`\\.${generated[1]}\\s*\\{\\s*height: 44px;\\s*padding: 8px;?\\s*\\}`));
  await noClass.and(workbenchFrame.locator(`.${generated[1]}`)).waitFor();
  assert.deepEqual(await noClass.evaluate(element => {
    const style = getComputedStyle(element);
    return [style.height, style.padding];
  }), ['44px', '8px']);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForSource(code => code === beforeMoveInline && read('responsive.css') === beforeMoveCss, 'undo the generated class and its base rule');
  console.log('PASS: create base rules with a media-only class or a dedicated JSX class, cancel, and undo');
  assert.deepEqual(errors, [], 'no browser errors');
  console.log('PASS: no browser errors');
} finally {
  await browser?.close();
  await vite?.close();
  fs.rmSync(project, { recursive: true, force: true });
}
