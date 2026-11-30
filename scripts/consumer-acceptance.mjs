import assert from 'node:assert/strict';
import { pollPreview } from './acceptance-poll.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createServer as createNetServer } from 'node:net';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'glide-consumer-')));
const npmCli = [process.env.npm_execpath,
  path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
].find(candidate => candidate && fs.existsSync(candidate));
assert.ok(npmCli, 'Run this test with npm run test:consumer so npm is available.');
// npm run exports the developer's own npm settings as npm_config_* variables. A user-level
// "allow-scripts" setting makes the nested project install fail, so it is not passed on.
const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_allow[-_]scripts$/i.test(key)));
const runNpm = (args, cwd) => execFileSync(process.execPath, [npmCli, ...args], {
  cwd, encoding: 'utf8', timeout: 180000, env: npmEnv,
});
let cli, browser, vite, production;
const packageVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
async function waitForSource(project, predicate, file = 'App.tsx') {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate(fs.readFileSync(path.join(project, file), 'utf8'))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for the browser mutation to persist.');
}
try {
  const packed = JSON.parse(runNpm(['pack', '--json', '--pack-destination', temp], root));
  fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ name: 'glide-isolated-consumer', private: true, type: 'module' }));
  runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org', path.join(temp, packed[0].filename)], temp);
  const requireConsumer = createRequire(path.join(temp, 'package.json'));
  const entry = requireConsumer.resolve('@srivarsank/glide');
  assert.ok(entry.startsWith(temp), 'Consumer must resolve the installed tarball');
  assert.equal(fs.lstatSync(path.dirname(entry)).isSymbolicLink(), false);
  const cliPath = path.join(path.dirname(entry), 'cli.js');
  const empty = path.join(temp, 'empty');
  fs.mkdirSync(empty);
  fs.writeFileSync(path.join(empty, 'glide.config.js'), 'throw new Error("Help must not load config");');
  const before = fs.readdirSync(empty);
  for (const flag of ['--help', '-h', '--version', '-v']) {
    const output = execFileSync(process.execPath, [cliPath, flag], { cwd: empty, encoding: 'utf8', timeout: 10000 });
    if (flag.includes('help') || flag === '-h') assert.match(output, /Usage: glide/);
    else assert.equal(output.trim(), packageVersion);
    assert.deepEqual(fs.readdirSync(empty), before, 'Informational flags must not write files');
  }
  console.log('PASS: isolated install and side-effect-free CLI flags');
  const { VERSION } = await import(pathToFileURL(entry));
  assert.equal(VERSION, JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version);
  const manifest = JSON.parse(fs.readFileSync(path.resolve(path.dirname(entry), '../package.json')));
  assert.equal(Object.hasOwn(manifest.dependencies, '@babel/core'), false);
  const { default: babelPlugin } = await import(pathToFileURL(requireConsumer.resolve('@srivarsank/glide/babel-plugin')));
  assert.equal(babelPlugin({ types: requireConsumer('@babel/types') }).name, 'glide-source-stamping');

  const project = path.join(temp, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'index.html'), '<html><head><style>@keyframes entrance { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } } main { animation: entrance 20s ease; }</style></head><body><script type="module" src="/App.tsx"></script></body></html>');
  fs.writeFileSync(path.join(project, 'fixture.css'), '/* Acceptance fixture */\n');
  fs.writeFileSync(path.join(project, 'App.tsx'), `import './fixture.css';
function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'style') Object.assign(el.style, value);
      else el.setAttribute(key === 'className' ? 'class' : key, value);
    }
    el.append(...children.filter(child => child !== false && child !== null)); return el;
  }
  document.body.style.minHeight = '1400px';
  document.body.append(<button title="Fixture title" style={{ width: '160px', height: '60px' }}>Consumer button</button>);
  document.body.append(<main style={{ position: 'relative', width: '600px', height: '300px', marginTop: '140px' }}></main>);
`);
  const { createServer, build, preview } = await import(pathToFileURL(requireConsumer.resolve('vite')));
  const { glideSourceStamping } = await import(pathToFileURL(requireConsumer.resolve('@srivarsank/glide/vite-plugin')));
  // Serve one page without Vite's HTML transform to exercise Glide's standalone bridge.
  const standalonePage = {
    name: 'standalone-selection-fixture',
    configureServer(server) {
      server.middlewares.use('/linked-preview', (_request, answer) => {
        answer.setHeader('Content-Type', 'text/html');
        answer.end('<!doctype html><html><head></head><body><a href="/">Return to app</a></body></html>');
      });
      server.middlewares.use('/standalone-layout', (_request, answer) => {
        answer.setHeader('Content-Type', 'text/html');
        answer.end('<!doctype html><html><head><script type="module" src="/@vite/client"></script></head><body><script type="module" src="/App.tsx"></script></body></html>');
      });
    },
  };
  vite = await createServer({ root: project, configFile: false, esbuild: { jsxFactory: 'h' }, plugins: [standalonePage, glideSourceStamping()], server: { host: '127.0.0.1', port: 0, watch: { usePolling: true } } });
  await vite.listen();
  const targetPort = vite.httpServer.address().port;
  const reserve = createNetServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const editorPort = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  fs.writeFileSync(path.join(project, 'glide.config.json'), JSON.stringify({ port: editorPort, targetPort, defaultViewport: { width: 800, height: 600 } }));
  cli = spawn(process.execPath, [cliPath, '--no-skills'], { cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  cli.stdout.on('data', data => { logs += data; });
  cli.stderr.on('data', data => { logs += data; });
  // Wait for the installed CLI to report a listening server.
  const origin = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    const poll = setInterval(() => {
      const match = logs.match(/ws:\/\/(?:localhost|127\.0\.0\.1):(\d+)/);
      if (match && Number(match[1]) > 0) { clearInterval(poll); resolve(`http://127.0.0.1:${match[1]}`); }
      else if (Date.now() > deadline || cli.exitCode !== null) { clearInterval(poll); reject(new Error(logs)); }
    }, 100);
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const outbound = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) { outbound.push(url.href); return route.abort(); }
    return route.continue();
  });
  // Vite's HMR client connects to the preview origin; the proxy hands it to Vite.
  const hmrConnected = new Promise(resolve => page.on('websocket', socket => {
    if (!socket.url().includes('token=')) return;
    socket.on('framereceived', ({ payload }) => { if (String(payload).includes('"type":"connected"')) resolve(true); });
  }));
  await page.goto(origin);
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  const frame = page.frameLocator('iframe[title="App preview"]');
  await frame.locator('main').waitFor();
  const previewIsolation = await frame.locator('main').evaluate(() => {
    let canReadEditor = false;
    try { canReadEditor = !!window.parent.document; } catch {}
    return { origin: window.location.origin, canReadEditor };
  });
  assert.equal(previewIsolation.origin, origin.replace('127.0.0.1', 'localhost'));
  assert.equal(previewIsolation.canReadEditor, false, 'The preview cannot read the editor document');
  assert.equal(await Promise.race([hmrConnected, new Promise(resolve => setTimeout(resolve, 10000, false))]), true,
    'Preview HMR socket must reach the dev server through the proxy');
  assert.equal(await frame.locator('main').evaluate(el => getComputedStyle(el).opacity), '1', 'Design mode must not freeze entrance animations at opacity zero');
  assert.equal(await frame.locator('main').evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.deepEqual(outbound, [], 'Editor must not request remote assets');
  assert.deepEqual(errors, [], 'Served editor must run without browser errors');
  console.log('PASS: installed CLI serves the editor offline, with an isolated preview and HMR through the proxy');

  await build({ root: project, configFile: false, esbuild: { jsxFactory: 'h' }, plugins: [], logLevel: 'error' });
  production = await preview({ root: project, configFile: false, plugins: [], preview: { host: '127.0.0.1', port: 0 } });
  await page.goto(`http://127.0.0.1:${production.httpServer.address().port}`);
  const productionButton = page.getByRole('button', { name: 'Consumer button' });
  await productionButton.waitFor();
  assert.equal(await productionButton.getAttribute('data-gl-source'), null);
  assert.deepEqual(outbound, []);
  assert.deepEqual(errors, []);
  console.log('PASS: production build renders without Glide');

  await page.goto(origin);
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  const reactFrame = page.frameLocator('iframe[title="App preview"]');
  const reactButton = reactFrame.getByRole('button', { name: 'Consumer button' });
  const reactLayer = page.getByRole('button', { name: 'Consumer button', exact: true });
  await reactButton.hover();
  await reactLayer.locator('..').and(page.locator('[data-hovered="true"]')).waitFor();
  await reactButton.click();
  await page.getByRole('button', { name: 'Consumer button', exact: true, pressed: true }).waitFor();
  const reactWidth = page.getByRole('textbox', { name: 'Width', exact: true });
  async function waitForStyles(locator, expected) {
    const actual = await pollPreview(() => locator.evaluate((element, properties) =>
      Object.fromEntries(properties.map(property => [property, getComputedStyle(element).getPropertyValue(property)])),
    Object.keys(expected)), values => Object.entries(expected).every(([property, value]) => values[property] === value));
    assert.deepEqual(actual, expected);
  }

  const padding = page.getByRole('textbox', { name: 'Top padding', exact: true });
  const originalWidth = await reactWidth.inputValue();
  await reactWidth.fill('-3');
  await reactWidth.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Enter a non-negative pixel value.' }).waitFor();
  assert.equal(await reactWidth.inputValue(), originalWidth, 'An invalid edit returns to the live value');
  await reactWidth.fill('320');
  await reactWidth.press('Enter');
  await waitForSource(project, css => /width:\s*320px/.test(css), 'fixture.css');
  await waitForStyles(reactButton, {"width": "320px"});
  await padding.fill('18');
  await padding.press('Enter');
  await waitForSource(project, css => /padding-top:\s*18px/.test(css), 'fixture.css');
  await waitForStyles(reactButton, {"padding-top": "18px"});
  await page.getByRole('button', { name: 'Consumer button', exact: true, pressed: true }).waitFor();
  assert.deepEqual(outbound, []);
  assert.deepEqual(errors, []);
  console.log('PASS: packaged Astryx React editor, canvas selection, and sequential source edits after reload');

  await page.getByRole('combobox', { name: 'Display', exact: true }).click();
  await page.getByRole('option', { name: 'Flex', exact: true }).click();
  await waitForSource(project, css => /display:\s*flex/.test(css), 'fixture.css');
  await waitForStyles(reactButton, {"display": "flex"});
  await page.getByRole('group', { name: 'Direction', exact: true })
    .getByRole('button', { name: 'Vertical', exact: true }).click();
  await waitForStyles(reactButton, {"flex-direction": "column"});
  for (const [label, value, style] of [
    ['Row gap', '12', 'row-gap: 12px'],
    ['Left margin', '-4', 'margin-left: -4px'],
    ['Font size', '20', 'font-size: 20px'],
    ['Fill', '#2255bb', 'background-color: rgb(34, 85, 187)'],
    ['Opacity', '85', 'opacity: 0.85'],
  ]) {
    const field = page.getByRole('textbox', { name: label, exact: true });
    await field.fill(value);
    await field.press('Enter');
    const [property, valueInPreview] = style.split(': ');
    await waitForStyles(reactButton, { [property]: valueInPreview });
  }
  await reactLayer.and(page.getByRole('button', { pressed: true })).waitFor();
  console.log('PASS: flex direction, gap, margin, typography, fill, and opacity persist to the live preview');

  const layersPanel = page.getByRole('complementary', { name: 'Layers panel' });
  const layersToggle = page.getByRole('button', { name: 'Layers', exact: true });
  await layersToggle.click();
  await layersPanel.waitFor({ state: 'hidden' });
  await layersToggle.click();
  await reactLayer.and(page.getByRole('button', { pressed: true })).waitFor();

  const tools = page.getByRole('toolbar', { name: 'Canvas tools' });
  const zoom = tools.locator('output');
  const initialZoom = await zoom.textContent();
  await tools.getByRole('button', { name: 'Zoom in' }).click();
  assert.notEqual(await zoom.textContent(), initialZoom);
  await tools.getByRole('button', { name: 'Fit' }).click();
  assert.equal(await zoom.textContent(), initialZoom);

  const viewport = page.getByRole('combobox', { name: 'Viewport', exact: true });
  const viewportSize = () => reactFrame.locator('html').evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const desktopViewport = await viewportSize();
  async function chooseViewport(name) {
    await viewport.click();
    await page.getByRole('option', { name, exact: true }).click();
  }
  await chooseViewport('Tablet');
  assert.deepEqual(await viewportSize(), { width: 768, height: desktopViewport.height });
  await chooseViewport('Mobile');
  assert.deepEqual(await viewportSize(), { width: 390, height: desktopViewport.height });
  assert.ok(await reactFrame.locator('html').evaluate(() => matchMedia('(max-width: 480px)').matches));
  await tools.getByRole('button', { name: 'Zoom in' }).click();
  assert.equal((await viewportSize()).width, 390);
  await chooseViewport('Custom');
  const customWidth = page.getByRole('textbox', { name: 'Viewport width' });
  await customWidth.fill('239');
  await customWidth.press('Enter');
  assert.equal((await viewportSize()).width, 390);
  await customWidth.fill('540');
  await customWidth.press('Enter');
  assert.equal((await viewportSize()).width, 540);
  assert.equal(await reactFrame.locator('html').evaluate(() => matchMedia('(max-width: 480px)').matches), false);
  await chooseViewport('Desktop');
  assert.deepEqual(await viewportSize(), desktopViewport);
  await chooseViewport('Custom');
  assert.equal((await viewportSize()).width, 540);
  await chooseViewport('Desktop');
  await tools.getByRole('button', { name: 'Fit' }).click();
  console.log('PASS: responsive iframe viewport, remembered custom width, and independent zoom');


  await tools.getByRole('button', { name: 'Preview', exact: true }).click();
  await reactFrame.locator('html:not([data-glide-design-mode])').waitFor();
  await reactButton.evaluate(() => window.location.assign('/linked-preview'));
  const returnLink = reactFrame.getByRole('link', { name: 'Return to app' });
  assert.equal(await returnLink.getAttribute('href'), '/');
  await page.getByRole('button', { name: 'Return to app', exact: true }).waitFor();
  await reactFrame.locator('html:not([data-glide-design-mode])').waitFor();
  await returnLink.click();
  await reactLayer.waitFor();
  await reactLayer.click();
  await tools.getByRole('button', { name: 'Select', exact: true, pressed: true }).waitFor();
  await reactFrame.locator('button[data-glide-selected]').filter({ hasText: 'Consumer button' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: collapsible layers, zoom, and interactive preview navigation with authored URLs');

  const appFile = path.join(project, 'App.tsx');
  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="auto-layout-fixture" style={{ width: '300px', height: '220px' }}>
  <p>Alpha layer</p><p>Beta layer</p><p>Gamma layer</p>
</section>);
document.body.append(<section className="legacy-layout-fixture">
  <div style={{ display: 'flex', flexDirection: 'column' }}><p>Legacy layer</p></div>
</section>);\n`);
  const layoutFixture = reactFrame.locator('.auto-layout-fixture');
  const alpha = layersPanel.getByRole('button', { name: 'Alpha layer', exact: true });
  const beta = layersPanel.getByRole('button', { name: 'Beta layer', exact: true });
  const gamma = layersPanel.getByRole('button', { name: 'Gamma layer', exact: true });
  await alpha.click();
  await gamma.click({ modifiers: ['Shift'] });
  await page.getByText('2 layers selected', { exact: true }).waitFor();
  await reactFrame.locator('html[data-glide-workbench-overlay="multiple"]').waitFor();
  const beforeWrap = fs.readFileSync(appFile, 'utf8');
  await page.keyboard.press('Shift+A');
  await page.getByRole('alert').filter({ hasText: 'Group only adjacent siblings' }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeWrap);
  await gamma.click({ modifiers: ['Shift'] });
  await beta.click({ modifiers: ['Shift'] });
  await page.getByText('2 layers selected', { exact: true }).waitFor();
  await page.keyboard.press('Shift+A');
  const wrapper = layoutFixture.locator('[data-gl-auto-layout]');
  await wrapper.locator(':scope > p').nth(1).waitFor();
  assert.deepEqual(await wrapper.locator(':scope > p').allTextContents(), ['Alpha layer', 'Beta layer']);
  await wrapper.and(layoutFixture.locator('[data-glide-selected]')).waitFor();
  await waitForSource(project, code => /<div(?=[^>]*className=)(?=[^>]*data-gl-auto-layout)[^>]*>\s*<p>Alpha layer<\/p><p>Beta layer<\/p>/.test(code));
  await waitForStyles(wrapper, { display: 'flex', 'flex-direction': 'column' });
  assert.equal(await wrapper.getAttribute('data-gl-auto-layout'), '');
  const wrappedSource = fs.readFileSync(appFile, 'utf8');
  const removeLayout = page.getByRole('button', { name: 'Remove auto layout', exact: true });
  await removeLayout.click();
  await wrapper.waitFor({ state: 'hidden' });
  await layoutFixture.locator(':scope > p').nth(2).waitFor();
  assert.deepEqual(await layoutFixture.locator(':scope > p').allTextContents(), ['Alpha layer', 'Beta layer', 'Gamma layer']);
  await alpha.and(page.getByRole('button', { pressed: true })).waitFor();
  const unwrappedSource = fs.readFileSync(appFile, 'utf8');
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await wrapper.locator(':scope > p').nth(1).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), wrappedSource);
  const gammaPreview = layoutFixture.getByText('Gamma layer', { exact: true });
  await gammaPreview.evaluate(el => { el.tabIndex = -1; el.focus(); });
  await page.keyboard.press('Control+Shift+Z');
  await wrapper.waitFor({ state: 'hidden' });
  await layoutFixture.locator(':scope > p').nth(2).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), unwrappedSource);
  console.log('PASS: Undo restores the saved wrapper and Redo from inside the canvas removes it again');

  const legacyWrapper = reactFrame.locator('.legacy-layout-fixture > div');
  await legacyWrapper.click({ position: { x: 3, y: 3 } });
  await removeLayout.click();
  await legacyWrapper.waitFor({ state: 'hidden' });
  await reactFrame.locator('.legacy-layout-fixture > p').waitFor();
  console.log('PASS: unwrapping current and legacy auto layouts restores child order and selection');

  const fixtureLayer = layersPanel.getByRole('button', { name: 'auto-layout-fixture', exact: true });
  await fixtureLayer.click();
  await reactFrame.locator('.auto-layout-fixture[data-glide-selected]').waitFor();
  await fixtureLayer.and(page.getByRole('button', { pressed: true })).waitFor();
  const fixtureHeading = layoutFixture.locator(':scope > p').last();
  await fixtureHeading.evaluate(el => { el.tabIndex = -1; el.focus(); });
  await page.keyboard.press('Shift+A');
  await waitForStyles(layoutFixture, {"display": "flex"});
  assert.deepEqual(errors, []);
  console.log('PASS: Shift+A wraps adjacent siblings, selects the wrapper, and works inside the preview');

  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="resize-fixture" style={{ display: 'flex', width: '360px', height: '140px', columnGap: '12px' }}>
  <div className="resize-target" style={{ flexGrow: '0', flex: '0 0 auto', width: '80px', height: '40px' }}>Size target</div>
  <div style={{ flex: '0 0 auto', width: '100px' }}>Fixed sibling</div>
</section>);\n`);
  const resizeTarget = reactFrame.locator('.resize-target');
  const resizeLayer = layersPanel.getByRole('button', { name: 'Size target', exact: true });
  // Let the current page receive the source update before navigating, so its
  // pending Vite reload cannot interrupt the navigation to the raw HTML route.
  await resizeTarget.waitFor();
  await Promise.all([
    page.waitForEvent('framenavigated', frame => new URL(frame.url()).pathname === '/standalone-layout'),
    reactButton.evaluate(() => window.location.assign('/standalone-layout')),
  ]);
  await resizeTarget.waitFor();
  await resizeLayer.click();
  await resizeTarget.and(reactFrame.locator('[data-glide-selected]')).waitFor();

  async function chooseSize(axis, mode) {
    await page.getByRole('combobox', { name: axis + ' mode', exact: true }).click();
    await page.getByRole('option', { name: mode, exact: true }).click();
  }
  await chooseSize('Width', 'Fill');
  await waitForStyles(resizeTarget, {"flex": "1 1 0px"});
  assert.equal(await resizeTarget.evaluate(el => el.offsetWidth), 248);
  await chooseSize('Height', 'Fill');
  await waitForStyles(resizeTarget, {"height": "140px"});
  assert.equal(await resizeTarget.evaluate(el => el.offsetHeight), 140);
  await chooseSize('Width', 'Hug');
  await waitForSource(project, css => /\.resize-target\s*\{[^}]*width:\s*fit-content/.test(css), 'fixture.css');
  await page.getByRole('combobox', { name: 'Width mode', exact: true }).filter({ hasText: 'Hug' }).waitFor();
  const huggedWidth = await pollPreview(() => resizeTarget.evaluate(el => el.offsetWidth), width => width > 0 && width < 100);
  assert.ok(huggedWidth > 0 && huggedWidth < 100);
  assert.equal(await resizeTarget.evaluate(el => el.offsetHeight), 140);
  await chooseSize('Width', 'Fixed');
  const fixedWidth = page.getByRole('textbox', { name: 'Width', exact: true });
  await fixedWidth.fill('120');
  await fixedWidth.press('Enter');
  await waitForStyles(resizeTarget, {"width": "120px"});
  assert.equal(await resizeTarget.evaluate(el => el.offsetWidth), 120);
  await page.reload();
  await resizeLayer.click();
  await page.getByRole('combobox', { name: 'Width mode', exact: true }).getByText('Fixed', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: 'Height mode', exact: true }).getByText('Fill', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: Hug, Fill on both axes, and Fixed sizing persist and reflect the authored styles');

  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="reorder-fixture">
  <div className="moving-layer"><strong>Nested child</strong></div>
  <p>First anchor</p>
  <p>Second anchor</p>
</section>);\n`);
  const reorderFixture = reactFrame.locator('.reorder-fixture');
  await reorderFixture.waitFor();
  await page.reload();
  const movingLayer = layersPanel.getByRole('button', { name: 'moving-layer', exact: true });
  const movingRow = movingLayer.locator('..');
  const secondRow = layersPanel.getByRole('button', { name: 'Second anchor', exact: true }).locator('..');
  await movingRow.scrollIntoViewIfNeeded();
  await secondRow.scrollIntoViewIfNeeded();
  const grip = await movingRow.locator('.layer-grip').boundingBox();
  const target = await secondRow.boundingBox();
  assert.ok(grip && target);
  const beforeDrag = fs.readFileSync(appFile, 'utf8');
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height - 4, { steps: 5 });
  await secondRow.and(layersPanel.locator('[data-drop="after"]')).waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeDrag);
  await secondRow.and(layersPanel.locator('[data-drop="after"]')).waitFor({ state: 'hidden' });

  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height - 4, { steps: 5 });
  await secondRow.and(layersPanel.locator('[data-drop="after"]')).waitFor();
  await page.mouse.up();
  await reorderFixture.locator(':scope > .moving-layer:last-child > strong').waitFor();
  await movingLayer.and(page.getByRole('button', { pressed: true })).waitFor();
  const afterDrag = fs.readFileSync(appFile, 'utf8');
  assert.ok(afterDrag.indexOf('Second anchor') < afterDrag.indexOf('className="moving-layer"'));
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await reorderFixture.locator(':scope > .moving-layer:first-child').waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeDrag);
  await tools.getByRole('button', { name: 'Redo', exact: true }).click();
  await reorderFixture.locator(':scope > .moving-layer:last-child').waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), afterDrag);
  await movingLayer.press('Alt+ArrowUp');
  await reorderFixture.locator(':scope > .moving-layer:nth-child(2)').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: layer drag indicator, Escape, sibling order, keyboard movement, and Undo/Redo');

  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="reparent-fixture">
  <div className="origin-parent"><div className="relocated-layer"><strong>Keep this descendant</strong></div></div>
  <aside className="destination-parent" />
</section>);\n`);
  const reparentFixture = reactFrame.locator('.reparent-fixture');
  const relocatedLayer = layersPanel.getByRole('button', { name: 'relocated-layer', exact: true });
  const destinationRow = layersPanel.getByRole('button', { name: 'destination-parent', exact: true }).locator('..');
  await reparentFixture.waitFor();
  const beforeReparent = fs.readFileSync(appFile, 'utf8');
  await relocatedLayer.scrollIntoViewIfNeeded();
  await destinationRow.scrollIntoViewIfNeeded();
  const reparentGrip = await relocatedLayer.locator('..').locator('.layer-grip').boundingBox();
  const reparentDrop = await destinationRow.boundingBox();
  assert.ok(reparentGrip && reparentDrop);
  await page.mouse.move(reparentGrip.x + reparentGrip.width / 2, reparentGrip.y + reparentGrip.height / 2);
  await page.mouse.down();
  await page.mouse.move(reparentDrop.x + reparentDrop.width / 2, reparentDrop.y + reparentDrop.height / 2, { steps: 5 });
  await destinationRow.and(layersPanel.locator('[data-drop="inside"]')).waitFor();
  await page.mouse.up();
  await reparentFixture.locator('.destination-parent > .relocated-layer > strong').waitFor();
  await relocatedLayer.and(page.getByRole('button', { pressed: true })).waitFor();
  const afterReparent = fs.readFileSync(appFile, 'utf8');
  assert.notEqual(afterReparent, beforeReparent);
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await reparentFixture.locator('.origin-parent > .relocated-layer > strong').waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeReparent);
  await tools.getByRole('button', { name: 'Redo', exact: true }).click();
  await reparentFixture.locator('.destination-parent > .relocated-layer > strong').waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), afterReparent);
  assert.deepEqual(errors, []);
  console.log('PASS: drag into an empty parent, retain descendants and selection, and Undo/Redo the move');

  await relocatedLayer.click();
  const descendant = reparentFixture.getByText('Keep this descendant', { exact: true });
  await reparentFixture.locator('.relocated-layer[data-glide-workbench-draggable]').waitFor();
  await descendant.click();
  await layersPanel.getByRole('button', { name: 'Keep this descendant', exact: true, pressed: true }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), afterReparent);

  fs.appendFileSync(appFile, `\ndocument.body.append(<p className="direct-edit-fixture" style={{ position: 'fixed', left: '100px', top: '100px', width: '120px', height: '48px' }}>Canvas text</p>);\n`);
  const direct = reactFrame.locator('.direct-edit-fixture');
  await direct.waitFor();
  await layersPanel.getByRole('button', { name: 'Canvas text', exact: true }).click();
  await direct.and(reactFrame.locator('[data-glide-selected]')).waitFor();
  const directHandle = page.getByRole('button', { name: 'Resize from the bottom-right edge', exact: true });
  await directHandle.waitFor();
  const resizeBox = await directHandle.boundingBox();
  const directBox = await direct.boundingBox();
  assert.ok(resizeBox && directBox);
  const canvasScale = directBox.width / await direct.evaluate(element => element.getBoundingClientRect().width);
  const sourceBeforeResize = fs.readFileSync(appFile, 'utf8');
  const resizeX = resizeBox.x + resizeBox.width / 2;
  const resizeY = resizeBox.y + resizeBox.height / 2;
  await page.mouse.move(resizeX, resizeY);
  await page.mouse.down();
  await page.mouse.move(resizeX + 40 * canvasScale, resizeY + 12 * canvasScale, { steps: 5 });
  await direct.and(reactFrame.locator('[style*="width: 160px"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), sourceBeforeResize);
  await page.mouse.up();
  await waitForSource(project, css => /\.direct-edit-fixture\s*\{[^}]*width:\s*160px/.test(css), 'fixture.css');
  assert.doesNotMatch(fs.readFileSync(appFile, 'utf8'), /direct-edit-fixture[^>]*width:/);
  await waitForStyles(direct, {"height": "60px"});

  async function editCanvasText(value) {
    await direct.dblclick();
    const editable = direct.and(reactFrame.locator('[contenteditable="plaintext-only"]'));
    await editable.waitFor();
    await editable.fill(value);
    await editable.press('Enter');
  }
  await editCanvasText('Edited on the canvas');
  await waitForSource(project, code => code.includes('>Edited on the canvas</p>'));
  await direct.filter({ hasText: /^Edited on the canvas$/ }).waitFor();
  console.log('PASS: direct canvas resize previews before save, and a double-click text edit persists');

  await page.reload();
  await layersPanel.getByRole('button', { name: 'Edited on the canvas', exact: true }).click();
  await direct.and(reactFrame.locator('[data-glide-selected]')).waitFor();
  const mode = page.getByLabel('Writeback mode');
  await mode.selectOption('staged');
  const beforeStaging = fs.readFileSync(appFile, 'utf8');
  const beforeStagingCss = fs.readFileSync(path.join(project, 'fixture.css'), 'utf8');
  const review = page.getByRole('button', { name: 'Review changes', exact: true });
  const diff = page.getByRole('dialog', { name: 'Source changes', exact: true });
  await reactWidth.fill('210');
  await reactWidth.press('Enter');
  await review.waitFor();
  await waitForStyles(direct, { width: '160px' });
  await editCanvasText('Staged canvas text');
  await direct.filter({ hasText: /^Staged canvas text$/ }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  const editorViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 800 });
  const propertiesToggle = page.getByRole('button', { name: 'Properties', exact: true });
  const propertiesBox = await propertiesToggle.boundingBox();
  assert.ok(propertiesBox && propertiesBox.x + propertiesBox.width <= 320, 'Staged review must leave the header controls accessible');
  await review.click();
  await diff.getByText(/Staged canvas text/).first().waitFor();
  await diff.getByText(/width: 210px/).first().waitFor();
  await diff.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await diff.waitFor({ state: 'hidden' });
  await page.setViewportSize(editorViewport);
  await direct.filter({ hasText: /^Edited on the canvas$/ }).waitFor();
  await waitForStyles(direct, { width: '160px' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  assert.equal(fs.readFileSync(path.join(project, 'fixture.css'), 'utf8'), beforeStagingCss);

  await reactWidth.fill('205');
  await reactWidth.press('Enter');
  await editCanvasText('Save both edits');
  await review.click();
  await diff.getByText(/Save both edits/).first().waitFor();
  const applyStaging = diff.getByRole('button', { name: 'Apply changes', exact: true });
  await applyStaging.click();
  await diff.waitFor({ state: 'hidden' });
  await waitForSource(project, css => /\.direct-edit-fixture\s*\{[^}]*width:\s*205px/.test(css), 'fixture.css');
  await waitForSource(project, code => code.includes('>Save both edits</p>'));
  await direct.filter({ hasText: /^Save both edits$/ }).waitFor();
  await mode.selectOption('instant');
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForSource(project, source => source === beforeStaging);
  await waitForSource(project, css => css === beforeStagingCss, 'fixture.css');
  await page.reload();
  await direct.filter({ hasText: /^Edited on the canvas$/ }).waitFor();
  await waitForStyles(direct, { width: '160px' });
  assert.deepEqual(errors, []);
  console.log('PASS: stage style and canvas text, review the actual diff, discard, and apply as one Undo step');

  await layersPanel.getByRole('button', { name: 'Edited on the canvas', exact: true }).click();
  const leftRuler = page.getByRole('button', { name: 'Draw vertical guide', exact: true });
  const moveBorder = page.getByRole('button', { name: 'Move layer', exact: true });
  await moveBorder.waitFor();
  await reactFrame.locator('html[data-glide-workbench-overlay="single"]').waitFor();
  assert.equal(await page.locator('.canvas-selection-size').textContent(), '160 × 60');
  assert.equal(await page.locator('.ruler-selection').count(), 2);

  // With the canvas magnified, panning moves the origin ticks while the rails stay at the viewport edges.
  const scene = page.locator('.canvas-scroll');
  const topZero = page.locator('.guide-rail[data-axis="x"] .ruler-tick[data-zero]');
  for (let step = 0; step < 5; step++) await tools.getByRole('button', { name: 'Zoom in' }).click();
  // Zoom buttons keep the canvas centre in place, so bring the artboard origin back into view first.
  await scene.evaluate(element => {
    const view = element.getBoundingClientRect();
    const board = element.querySelector('.artboard-frame').getBoundingClientRect();
    element.scrollLeft += board.left - view.left - 48;
    element.scrollTop += board.top - view.top - 48;
  });
  await topZero.waitFor();
  const zeroBeforePan = await topZero.boundingBox();
  const rulerBeforePan = await leftRuler.boundingBox();
  assert.ok(zeroBeforePan && rulerBeforePan);
  await scene.evaluate(element => { element.scrollLeft += 16; });
  await page.waitForFunction(x => {
    const tick = document.querySelector('.guide-rail[data-axis="x"] .ruler-tick[data-zero]');
    return tick && Math.abs(tick.getBoundingClientRect().x - x) <= 1;
  }, zeroBeforePan.x - 16);
  assert.deepEqual(await leftRuler.boundingBox(), rulerBeforePan);
  await tools.getByRole('button', { name: 'Fit' }).click();

  const rulerBox = await leftRuler.boundingBox();
  const iframeBox = await page.locator('iframe[title="App preview"]').boundingBox();
  const movingBox = await direct.boundingBox();
  const startX = await direct.evaluate(element => element.getBoundingClientRect().left);
  assert.ok(rulerBox && iframeBox && movingBox);
  const guideScale = movingBox.width / await direct.evaluate(element => element.getBoundingClientRect().width);
  const stageX = Math.round(startX + 40);
  const railY = movingBox.y + movingBox.height / 2;
  await page.mouse.move(rulerBox.x + rulerBox.width / 2, railY);
  await page.mouse.down();
  await page.mouse.move(iframeBox.x + stageX * guideScale, railY, { steps: 6 });
  await page.mouse.up();
  const guide = page.getByRole('button', { name: /^Vertical guide at \d+ px$/ });
  await guide.waitFor();
  const guideX = Number((await guide.getAttribute('aria-label')).match(/\d+/)[0]);
  await direct.and(reactFrame.locator('[data-glide-workbench-draggable]')).waitFor();
  const snapGuide = page.locator('.glide-canvas-snap-guide[data-axis="x"]');
  async function dragBodyToGuide() {
    const draggable = direct.and(reactFrame.locator('[data-glide-workbench-draggable]'));
    const rect = await pollPreview(() => draggable.evaluate(async element => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return element.isConnected && element.getBoundingClientRect().toJSON();
    }), rect => !!rect);
    const box = await draggable.boundingBox();
    assert.ok(rect && box);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const moveX = x + (guideX - rect.left) * (box.width / rect.width) - 3;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(moveX, y, { steps: 5 });
    await snapGuide.waitFor();
    assert.ok(Math.abs(await direct.evaluate(element => element.getBoundingClientRect().left) - guideX) <= 1);
    assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  }
  await dragBodyToGuide();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await snapGuide.waitFor({ state: 'detached' });
  await waitForStyles(direct, { translate: 'none' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  await dragBodyToGuide();
  await page.mouse.up();
  await waitForSource(project, css => /\.direct-edit-fixture\s*\{[^}]*translate:/.test(css), 'fixture.css');
  const settledGuide = await pollPreview(() => direct.evaluate(element => ({
    translate: element.style.translate, left: element.getBoundingClientRect().left,
  })), position => position.translate === '' && Math.abs(position.left - guideX) <= 1);
  assert.equal(settledGuide.translate, '');
  assert.ok(Math.abs(settledGuide.left - guideX) <= 1, `Expected left ${settledGuide.left} to snap to guide ${guideX}`);
  await guide.focus();
  await page.keyboard.press('Delete');
  await guide.waitFor({ state: 'detached' });
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForStyles(direct, { translate: 'none' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  assert.deepEqual(errors, []);
  console.log('PASS: dragging the element body snaps to guides, supports Escape, and saves one undoable move');

  await layersPanel.getByRole('button', { name: 'Edited on the canvas', exact: true }).click();
  await moveBorder.waitFor();
  const hit = await page.waitForFunction(() => {
    const border = document.querySelector('.glide-canvas-move-border');
    if (!border) return false;
    const bounds = border.getBoundingClientRect();
    const x = bounds.x + bounds.width / 4;
    const y = bounds.y + 3;
    return document.elementFromPoint(x, y) === border && { x, y };
  });
  const { x: borderX, y: borderY } = await hit.jsonValue();
  await page.mouse.move(borderX, borderY);
  await page.mouse.down();
  await page.mouse.move(borderX + 24, borderY, { steps: 5 });
  await direct.and(reactFrame.locator('[style*="translate:"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  await page.mouse.up();
  await waitForSource(project, css => /\.direct-edit-fixture\s*\{[^}]*translate:/.test(css), 'fixture.css');
  assert.equal(await direct.evaluate(el => el.style.translate), '');
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForStyles(direct, { translate: 'none' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  assert.deepEqual(errors, []);
  console.log('PASS: the selection border moves a layer and retains the resize and inline text entry points');

  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="canvas-flow-demo" style={{ position: 'fixed', top: '70px', left: '110px', width: '440px' }}>
    <div className="canvas-flow-source" style={{ display: 'flex', gap: '12px', padding: '12px', backgroundColor: '#eee' }}>
      <div style={{ width: '110px', height: '58px', translate: '12px 0px' }}>Move this card</div>
      <div style={{ width: '110px', height: '58px' }}>Stay in place</div>
      <div style={{ width: '110px', height: '58px' }}>Last card</div>
    </div>
    <div className="canvas-flow-target" style={{ display: 'flex', flexDirection: 'column', minHeight: '100px', marginTop: '32px', padding: '12px', backgroundColor: '#eee' }} />
  </section>);\n`);
  const sourceContainer = reactFrame.locator('.canvas-flow-source');
  const targetContainer = reactFrame.locator('.canvas-flow-target');
  const card = reactFrame.getByText('Move this card', { exact: true });
  const flowLayer = layersPanel.getByRole('button', { name: 'Move this card', exact: true });
  await card.waitFor();
  const beforeFlow = fs.readFileSync(appFile, 'utf8');
  async function dragLayoutCard(destination, position = .5) {
    await flowLayer.click();
    await card.and(reactFrame.locator('[data-glide-workbench-draggable]')).waitFor();
    const from = await card.boundingBox();
    const to = await destination.boundingBox();
    assert.ok(from && to);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width * position, to.y + to.height / 2, { steps: 8 });
    await page.locator('.canvas-drop-frame[data-insertion="true"]').waitFor();
    await page.locator('.canvas-drop-line').waitFor();
  }
  await dragLayoutCard(sourceContainer.getByText('Stay in place', { exact: true }), .8);
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeFlow);
  await page.mouse.up();
  await sourceContainer.locator(':scope > div:nth-child(2)').filter({ hasText: 'Move this card' }).waitFor();
  assert.equal(await card.evaluate(node => getComputedStyle(node).translate), 'none');
  const afterReorder = fs.readFileSync(appFile, 'utf8');
  await dragLayoutCard(targetContainer);
  await page.mouse.up();
  await targetContainer.getByText('Move this card', { exact: true }).waitFor();
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await sourceContainer.locator(':scope > div:nth-child(2)').filter({ hasText: 'Move this card' }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), afterReorder);
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await sourceContainer.locator(':scope > div:first-child').filter({ hasText: 'Move this card' }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeFlow);
  assert.deepEqual(errors, []);
  console.log('PASS: auto layout shows the destination and insertion line, reorders or reparents, and undoes atomically');

  const moveMode = page.getByRole('combobox', { name: 'Move mode', exact: true });
  await moveMode.click();
  await page.getByRole('option', { name: 'Absolute move', exact: true }).click();
  await flowLayer.click();
  await card.and(reactFrame.locator('[data-glide-workbench-draggable]')).waitFor();
  const initial = await card.evaluate(node => node.getBoundingClientRect().toJSON());
  const cardHit = await card.boundingBox();
  assert.ok(cardHit);
  const cardScale = cardHit.width / initial.width;
  await page.mouse.move(cardHit.x + cardHit.width / 2, cardHit.y + cardHit.height / 2);
  await page.mouse.down();
  await page.mouse.move(cardHit.x + cardHit.width / 2 + 28 * cardScale, cardHit.y + cardHit.height / 2 + 14 * cardScale, { steps: 6 });
  await page.locator('.canvas-drop-frame[data-insertion="false"]').waitFor();
  assert.equal(await page.locator('.canvas-drop-line').count(), 0);
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeFlow);
  await page.mouse.up();
  await waitForStyles(card, { position: 'absolute' });
  const absoluteRect = await card.evaluate(node => node.getBoundingClientRect().toJSON());
  assert.ok(Math.abs(absoluteRect.x - initial.x - 28) <= 2 && Math.abs(absoluteRect.y - initial.y - 14) <= 2);
  const absoluteSource = fs.readFileSync(appFile, 'utf8');
  await moveMode.click();
  await page.getByRole('option', { name: 'Auto move', exact: true }).click();
  await dragLayoutCard(sourceContainer.getByText('Stay in place', { exact: true }), .8);
  await page.mouse.up();
  await sourceContainer.locator(':scope > div:nth-child(2)').filter({ hasText: 'Move this card' }).waitFor();
  await waitForStyles(card, { position: 'static' });
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForStyles(card, { position: 'absolute' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), absoluteSource);
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await sourceContainer.locator(':scope > div:first-child').filter({ hasText: 'Move this card' }).waitFor();
  await waitForStyles(card, { position: 'static' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeFlow);
  assert.deepEqual(errors, []);
  console.log('PASS: absolute mode preserves the chosen pixels, and Auto mode returns the card to flow');

  fs.appendFileSync(appFile, `\ndocument.body.append(<section className="edge-selection-fixture"
    style={{ position: 'fixed', left: '100px', top: '70px', display: 'flex', width: '360px', height: '70px' }}>
    <button type="button" style={{ width: '160px' }}>Select behind the border</button>
    <button type="button" style={{ width: '160px' }}>Second edge target</button>
  </section>);\n`);
  const edgeFixture = reactFrame.locator('.edge-selection-fixture');
  const edgeTarget = edgeFixture.getByRole('button', { name: 'Select behind the border', exact: true });
  const edgeLayer = layersPanel.getByRole('button', { name: 'Select behind the border', exact: true });
  const containerLayer = layersPanel.getByRole('button', { name: 'edge-selection-fixture', exact: true });
  await containerLayer.click();
  await edgeFixture.and(reactFrame.locator('[data-glide-workbench-draggable]')).waitFor();
  const edgeBefore = fs.readFileSync(appFile, 'utf8');
  const edgeBox = await edgeTarget.boundingBox();
  assert.ok(edgeBox);
  const edgePoint = { x: edgeBox.x + edgeBox.width / 3, y: edgeBox.y + 1.5 };
  assert.ok(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('glide-canvas-move-border'), edgePoint));
  await page.mouse.click(edgePoint.x, edgePoint.y);
  await edgeLayer.and(page.getByRole('button', { pressed: true })).waitFor();
  await edgeTarget.and(reactFrame.locator('[data-glide-selected]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), edgeBefore);
  assert.deepEqual(errors, []);
  console.log('PASS: a short click on the move border selects the element under it without moving the layer');

  fs.appendFileSync(appFile, `\ndocument.body.append(<main className="block-reorder-example" style={{ position: 'fixed', left: '160px', top: '90px', width: '380px', zIndex: '2000' }}>
    <section className="block-demo-hero" style={{ display: 'flex', height: '74px', backgroundColor: '#eee' }}>
      <h1>Block demo hero title</h1>
    </section>
    <section className="block-demo-workflow" style={{ height: '74px', backgroundColor: '#ddd' }}>
      <h2>Block demo workflow title</h2>
    </section>
    <section className="block-demo-samples" style={{ height: '60px', backgroundColor: '#eee' }}>
      <h2>Block demo samples title</h2>
    </section>
  </main>);\n`);
  const blockGroup = reactFrame.locator('.block-reorder-example');
  const blockSelectors = { 'block-demo-hero': blockGroup.locator('.block-demo-hero'),
    'block-demo-workflow': blockGroup.locator('.block-demo-workflow') };
  await blockGroup.waitFor();
  const originalBlockCode = fs.readFileSync(appFile, 'utf8');
  async function dragSiblingBlock(from, to, fraction) {
    await layersPanel.getByRole('button', { name: from, exact: true }).click();
    await blockSelectors[from].and(reactFrame.locator('[data-glide-workbench-draggable]')).waitFor();
    const start = await blockSelectors[from].boundingBox(), end = await blockSelectors[to].boundingBox();
    assert.ok(start && end);
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height * fraction, { steps: 7 });
    await page.locator('.canvas-drop-line[data-axis="y"]').waitFor();
    assert.equal(fs.readFileSync(appFile, 'utf8'), originalBlockCode);
    await page.mouse.up();
    await blockGroup.locator(':scope > .block-demo-workflow:first-child').waitFor();
    assert.deepEqual(await blockGroup.locator(':scope > section').evaluateAll(items => items.map(el => el.className)),
      ['block-demo-workflow', 'block-demo-hero', 'block-demo-samples']);
    assert.doesNotMatch(fs.readFileSync(appFile, 'utf8').split('className="block-reorder-example"')[1], /translate:/);
    await tools.getByRole('button', { name: 'Undo', exact: true }).click();
    await blockGroup.locator(':scope > .block-demo-hero:first-child').waitFor();
    assert.equal(fs.readFileSync(appFile, 'utf8'), originalBlockCode);
  }
  await dragSiblingBlock('block-demo-hero', 'block-demo-workflow', .8);
  await dragSiblingBlock('block-demo-workflow', 'block-demo-hero', .2);
  assert.deepEqual(errors, []);
  console.log('PASS: sibling blocks can reorder in both directions even when one block is itself flex');

  const inspectorCss = path.join(project, 'inspector.css');
  fs.writeFileSync(inspectorCss, `
.inspector-test-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.inspector-test-chip { color: rgb(12, 30, 40); }
@media (max-width: 600px) {
  .inspector-test-grid { grid-template-columns: 1fr; }
}
`);
  fs.appendFileSync(appFile, `
import './inspector.css';
document.body.append(<section className="inspector-test-grid">
  <button className="inspector-test-chip" style={{ backgroundColor: '#2255bb', color: '#eeeeee' }}>Inspector first</button>
  <button className="inspector-test-chip" style={{ backgroundColor: '#333333' }}>Inspector second</button>
  <button>Inspector third</button>
</section>);
`);
  const gridLayer = layersPanel.getByRole('button', { name: 'inspector-test-grid', exact: true });
  const firstChip = layersPanel.getByRole('button', { name: /^Inspector (first|edited)$/ });
  const secondChip = layersPanel.getByRole('button', { name: 'Inspector second', exact: true });
  const inspectorGrid = reactFrame.locator('.inspector-test-grid');
  const renderedFirst = inspectorGrid.getByRole('button', { name: /^Inspector (first|edited)$/ });
  const renderedSecond = inspectorGrid.getByRole('button', { name: 'Inspector second' });
  const cssSource = page.getByRole('combobox', { name: 'Edit styles in' });
  await gridLayer.click();
  await cssSource.click();
  await page.getByRole('option', { name: '.inspector-test-grid · Base · inspector.css', exact: true }).click();
  const columns = page.getByRole('textbox', { name: 'Columns', exact: true });
  await columns.and(page.locator('input[value="repeat(3, 1fr)"]')).waitFor();
  await columns.fill('2');
  await columns.press('Enter');
  await waitForSource(project, css => css.includes('repeat(2, minmax(0, 1fr))'), 'inspector.css');
  assert.match(fs.readFileSync(inspectorCss, 'utf8'), /max-width: 600px\) \{\s*\.inspector-test-grid \{ grid-template-columns: 1fr;/);
  await cssSource.click();
  await page.getByRole('option', { name: '.inspector-test-grid · (max-width: 600px) · inspector.css', exact: true }).click();
  await columns.fill('minmax(0, 1fr)');
  await columns.press('Enter');
  await waitForSource(project, css => css.includes('grid-template-columns: minmax(0, 1fr);'), 'inspector.css');
  assert.match(fs.readFileSync(inspectorCss, 'utf8'), /max-width: 600px\) \{\s*\.inspector-test-grid \{ grid-template-columns: minmax\(0, 1fr\);/);
  const viewportSelector = page.getByRole('combobox', { name: 'Viewport', exact: true });
  await viewportSelector.click();
  await page.getByRole('option', { name: 'Mobile', exact: true }).click();
  await page.locator('iframe[title="App preview"][style*="width: 390px"]').waitFor();
  assert.equal(await inspectorGrid.evaluate(el => el.ownerDocument.defaultView.innerWidth), 390);
  assert.equal((await inspectorGrid.evaluate(el => getComputedStyle(el).gridTemplateColumns)).split(' ').length, 1);
  await viewportSelector.click();
  await page.getByRole('option', { name: 'Desktop', exact: true }).click();
  assert.equal((await inspectorGrid.evaluate(el => getComputedStyle(el).gridTemplateColumns)).split(' ').length, 2);
  console.log('PASS: right-panel CSS source editing saves independent base and mobile Grid declarations');

  await mode.selectOption('staged');
  for (const trackSize of ['40px 1fr', '50px 1fr']) {
    const beforeCssDraft = fs.readFileSync(inspectorCss, 'utf8');
    await columns.fill(trackSize);
    await columns.press('Enter');
    await review.click();
    await diff.getByText(new RegExp('grid-template-columns: ' + trackSize)).waitFor();
    assert.equal(fs.readFileSync(inspectorCss, 'utf8'), beforeCssDraft);
    await applyStaging.click();
    await diff.waitFor({ state: 'hidden' });
    await waitForSource(project, css => css.includes('grid-template-columns: ' + trackSize), 'inspector.css');
  }
  await mode.selectOption('instant');
  console.log('PASS: consecutive staged edits re-read the saved CSS rule and keep the source diff accurate');

  await firstChip.click();
  await page.getByRole('button', { name: 'Reset Text color', exact: true }).click();
  await renderedFirst.and(reactFrame.locator('button:not([style*="color: rgb(238, 238, 238)"])')).waitFor();
  assert.equal(await renderedFirst.evaluate(el => getComputedStyle(el).color), 'rgb(12, 30, 40)');
  assert.doesNotMatch(fs.readFileSync(appFile, 'utf8'), /color: '#eeeeee'/);
  await page.getByRole('combobox', { name: 'Border style', exact: true }).click();
  await page.getByRole('option', { name: 'Dashed', exact: true }).click();
  await waitForStyles(renderedFirst, {"border-style": "dashed"});
  const lineHeight = page.getByRole('textbox', { name: 'Line height', exact: true });
  await lineHeight.fill('1.4');
  await lineHeight.press('Enter');
  await waitForSource(project, css => /line-height:\s*1\.4/.test(css), 'inspector.css');
  assert.equal(await renderedFirst.evaluate(el => el.style.lineHeight), '');
  await page.getByRole('textbox', { name: 'Text content', exact: true }).fill('Inspector edited');
  await page.getByRole('button', { name: 'Apply text', exact: true }).click();
  await inspectorGrid.getByRole('button', { name: 'Inspector edited', exact: true }).waitFor();
  await waitForSource(project, code => code.includes('>Inspector edited</button>'));
  await page.getByText('Build shadow', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Shadow X', exact: true }).fill('-3');
  await page.getByRole('button', { name: 'Apply shadow', exact: true }).click();
  await waitForSource(project, css => /box-shadow:\s*-3px 4px 12px 0px/.test(css), 'inspector.css');
  await waitForStyles(renderedFirst, { 'box-shadow': 'rgba(0, 0, 0, 0.18) -3px 4px 12px 0px' });
  console.log('PASS: inspector writes border style, unitless line height, literal text, and shadow controls');

  const beforeBatch = fs.readFileSync(appFile, 'utf8');
  await firstChip.click();
  await secondChip.click({ modifiers: ['Shift'] });
  const batchFill = page.getByRole('region', { name: 'Shared appearance' }).getByRole('textbox', { name: 'Fill', exact: true });
  assert.equal(await batchFill.inputValue(), 'Mixed');
  await batchFill.fill('#117766');
  await batchFill.press('Enter');
  for (const chip of [renderedFirst, renderedSecond]) {
    await waitForStyles(chip, {"background-color": "rgb(17, 119, 102)"});
  }
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await waitForStyles(renderedSecond, {"background-color": "rgb(51, 51, 51)"});
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch, 'One undo restores both selected layers');
  assert.deepEqual(errors, []);
  console.log('PASS: right-panel inline reset follows CSS and one undo restores a two-layer edit');
  await firstChip.click();
  await secondChip.click({ modifiers: ['Shift'] });
  await batchFill.waitFor();
  await mode.selectOption('staged');
  await batchFill.fill('#aa3300');
  await batchFill.press('Enter');
  await review.waitFor();
  await waitForStyles(renderedSecond, { 'background-color': 'rgb(51, 51, 51)' });
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch);
  await review.click();
  await diff.getByRole('button', { name: 'Apply changes', exact: true }).waitFor();
  await diff.getByText(/#aa3300/).first().waitFor();
  await diff.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await diff.waitFor({ state: 'hidden' });
  await waitForStyles(renderedSecond, {"background-color": "rgb(51, 51, 51)"});
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch);
  console.log('PASS: staged two-layer changes appear together in the source diff and discard without touching source');





} finally {
  await browser?.close();
  if (cli && cli.exitCode === null) { cli.kill(); await new Promise(resolve => cli.once('exit', resolve)); }
  await vite?.close();
  if (production) await new Promise(resolve => production.httpServer.close(resolve));
  // Keep the isolated consumer for inspecting failures; it never uses workspace links.
  console.log(`Consumer fixture: ${temp}`);
}
