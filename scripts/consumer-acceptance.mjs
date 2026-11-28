import assert from 'node:assert/strict';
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
  fs.writeFileSync(path.join(project, 'App.tsx'), `function h(tag, attrs, ...children) {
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
  fs.writeFileSync(path.join(project, 'Nested.tsx'), `function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
    el.append(...children);
    return el;
  }
  document.body.append(<section><h2><span>Nested title</span></h2><p>Nested paragraph</p></section>);
  document.body.append(<footer style="margin-top: 1400px"><div><p>Distant descendant</p></div></footer>);
  ['First nested instance', 'Second nested instance', 'Third nested instance'].forEach(label => document.body.append(<aside><div><h3>{label}</h3></div></aside>));
`);
  const { createServer, build, preview } = await import(pathToFileURL(requireConsumer.resolve('vite')));
  const { glideSourceStamping } = await import(pathToFileURL(requireConsumer.resolve('@srivarsank/glide/vite-plugin')));
  // Serve one page without Vite's HTML transform to exercise Glide's standalone bridge.
  const standalonePage = {
    name: 'standalone-selection-fixture',
    configureServer(server) {
      server.middlewares.use('/nested-selection', (_request, answer) => {
        answer.setHeader('Content-Type', 'text/html');
        answer.end('<!doctype html><html><head></head><body><script type="module" src="/Nested.tsx"></script></body></html>');
      });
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
  let propsRequests = 0;
  let onPropsReply;
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => {
      if (String(payload).includes('"type":"inspect-props"')) propsRequests++;
    });
    socket.on('framereceived', ({ payload }) => {
      if (String(payload).includes('"type":"source-props"') && String(payload).includes('"success":true')) onPropsReply?.();
    });
  });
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
  await page.locator('#mode-btn-live').click();
  await page.waitForFunction(() => document.querySelectorAll('svg.lucide').length > 10);
  await page.evaluate(() => document.fonts.ready);
  const frame = page.frameLocator('#app-iframe');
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
  await page.locator('#btn-help-floating').click();
  await page.locator('#editor-shortcut-dialog').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Close shortcuts' }).click();
  for (const screenWidth of [1280, 1600]) {
    await page.setViewportSize({ width: screenWidth, height: 1000 });
    const headerSize = await page.locator('header').evaluate(el => ({width: el.clientWidth, scroll: el.scrollWidth, children: [...el.children].map(child => ({class: child.className, width: child.getBoundingClientRect().width, right: child.getBoundingClientRect().right}))}));
    assert.ok(headerSize.scroll <= headerSize.width + 1, `Editor header must fit at ${screenWidth}px: ${JSON.stringify(headerSize)}`);
    await page.locator('#zoom-label').click();
    await page.locator('[data-canvas-zoom="0.5"]').click();
    assert.equal(await page.locator('#zoom-label').textContent(), '50%');
    await page.locator('#zoom-label').click();
    await page.locator('[data-canvas-zoom="1"]').click();
  }
  await frame.getByRole('button', { name: 'Consumer button' }).click();
  // Selection reaches the editor by postMessage after the click resolves.
  const selectedSource = await (await page.waitForFunction(() => selectedElement?.source)).jsonValue();
  await page.locator('#zoom-label').click();
  await page.locator('[data-canvas-zoom="selection"]').click();
  assert.equal(await page.evaluate(() => selectedElement.source), selectedSource, 'Zoom menu must retain selection');
  const fitButton = await frame.getByRole('button', { name: 'Consumer button' }).boundingBox();
  const fitCanvas = await page.locator('#canvas-container').boundingBox();
  assert.ok(Math.abs(fitButton.x + fitButton.width / 2 - fitCanvas.x - fitCanvas.width / 2) < 2, 'Fit selection centers the selected element');
  await page.locator('#zoom-fit').click();
  if (process.env.GLIDE_ACCEPTANCE_SCREENSHOT) await page.screenshot({ path: process.env.GLIDE_ACCEPTANCE_SCREENSHOT });
  console.log('PASS: polished shell at 1280/1600, shortcut help, zoom presets, fit selection');
  await page.locator('#edit-representation').selectOption('inline');
  const width = page.locator('#prop-w');
  const authoredTitle = await page.locator('#source-props').getByRole('textbox', { name: 'title' }).elementHandle();
  const initialTop = await page.evaluate(() => selectedRect.y);
  const propsBeforeScroll = propsRequests;
  await width.fill('221');
  for (const position of [12, 24, 36, 0]) {
    await frame.locator('main').evaluate((_, y) => new Promise(resolve => {
      window.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), { once: true });
      window.scrollTo(0, y);
    }), position);
    await page.waitForFunction(top => selectedRect && Math.abs(selectedRect.y - top) < 1, initialTop - position);
  }
  assert.equal(await width.inputValue(), '221', 'Scrolling must preserve the focused input');
  assert.equal(propsRequests, propsBeforeScroll, 'Layout refreshes must reuse the authored props for the same source revision');
  assert.equal(await authoredTitle.evaluate(input => input.isConnected), true, 'Scrolling must keep the authored props mounted');

  const refreshedProps = new Promise(resolve => { onPropsReply = resolve; });
  await width.fill('240');
  await width.press('Enter');
  await page.waitForFunction(() => document.querySelector('#prop-w')?.value === '240');
  await waitForSource(project, code => code.includes('240'));
  let propsReplyTimeout;
  try {
    await Promise.race([refreshedProps, new Promise((_, reject) => {
      propsReplyTimeout = setTimeout(() => reject(new Error('Instant save did not refresh authored props')), 10000);
    })]);
  } finally {
    clearTimeout(propsReplyTimeout);
    onPropsReply = undefined;
  }
  assert.equal(await authoredTitle.evaluate(input => input.isConnected), true, 'Instant save must keep unchanged authored props mounted');
  assert.deepEqual(outbound, [], 'Editor must not request remote assets');
  assert.deepEqual(errors, [], 'Served editor must run without browser errors');
  for (const asset of ['lucide.js', ...[300, 400, 500, 600, 700].map(w => `inter-${w}.woff2`)]) {
    const response = await fetch(`${origin}/__glide_assets__/${asset}`);
    assert.equal(response.status, 200, asset);
    assert.ok((await response.arrayBuffer()).byteLength > 1000);
  }
  console.log('PASS: installed CLI, offline editor icons/fonts, browser edit persisted to source');

  // Real pointer gestures must persist without a CSS/JSON position sidecar.
  await page.reload();
  const button = frame.getByRole('button', { name: 'Consumer button' });
  await button.click();
  const bounds = await button.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 32, bounds.y + bounds.height / 2 + 24, { steps: 6 });
  await page.mouse.up();
  await waitForSource(project, code => /left:/.test(code) && /top:/.test(code));
  await page.reload();
  await button.click();
  const handle = page.locator('#selection-group rect[width="8"]').nth(2);
  await handle.waitFor({ state: 'visible' });
  const handleBounds = await handle.boundingBox();
  assert.ok(handleBounds, 'Resize handle must be visible');
  await page.mouse.move(handleBounds.x + 4, handleBounds.y + 4);
  await page.mouse.down();
  await page.mouse.move(handleBounds.x + 44, handleBounds.y + 24, { steps: 6 });
  await page.mouse.up();
  await waitForSource(project, code => !/width:\s*['"]240px['"]/.test(code));
  await page.reload();
  const measure = el => {
    const style = getComputedStyle(el);
    return Object.fromEntries(['width', 'height', 'left', 'top', 'position'].map(key => [key, style[key]]));
  };
  const edited = await button.evaluate(measure);
  assert.ok(parseFloat(edited.width) > 240 && parseFloat(edited.height) > 60, 'Resize must alter rendered size');
  assert.equal(edited.position, 'relative');
  assert.equal(fs.existsSync(path.join(project, 'glide-positions.json')), false);
  assert.equal(await frame.locator('#__glide_positions__').count(), 0);

  // Exercise the selector fallback panel with an uninstrumented runtime node.
  await button.evaluate(el => {
    const node = document.createElement('button');
    node.textContent = 'Unmapped runtime node';
    node.style.cssText = 'display:block;margin-top:120px';
    document.body.appendChild(node);
  });
  await frame.getByRole('button', { name: 'Unmapped runtime node' }).click();
  console.log('Fallback selection:', await page.evaluate(() => ({
    selected: typeof selectedElement === 'undefined' ? null : selectedElement,
    pending: typeof isPendingPositionUpdate === 'undefined' ? null : isPendingPositionUpdate,
    banner: document.getElementById('source-mapping-error')?.outerHTML,
  })));
  await page.locator('#source-mapping-error').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#props-content').evaluate(el => el.inert), true);
  await button.click();
  await page.locator('#source-mapping-error').waitFor({ state: 'hidden' });

  // Draw through the real canvas gesture and verify both source and runtime geometry.
  await page.reload();
  await frame.locator('main').waitFor();
  await page.waitForFunction(() => typeof currentFile === 'string' && fileDigests.size > 0);
  const iframeBounds = await page.locator('#app-iframe').boundingBox();
  const scale = iframeBounds.width / 800;
  const mainBounds = await frame.locator('main').boundingBox();
  await page.evaluate(() => setTool('rect'));
  await page.mouse.move(mainBounds.x + 40 * scale, mainBounds.y + 40 * scale);
  await page.mouse.down();
  await page.mouse.move(mainBounds.x + 160 * scale, mainBounds.y + 120 * scale, { steps: 8 });
  await page.mouse.up();
  await waitForSource(project, code => /backgroundColor:/.test(code));
  const shape = frame.locator('main > div');
  await shape.waitFor();
  const shapeStyle = await shape.evaluate(measure);
  assert.equal(shapeStyle.position, 'absolute');
  assert.ok(Math.abs(parseFloat(shapeStyle.left) - 40) <= 1);
  assert.ok(Math.abs(parseFloat(shapeStyle.top) - 40) <= 1);
  assert.ok(Math.abs(parseFloat(shapeStyle.width) - 120) <= 1);
  await shape.click();
  await page.locator('#btn-move-to-canvas').click();
  await waitForSource(project, code => /false &&/.test(code));
  await page.locator('[data-workspace-id]').waitFor();
  await shape.waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('[data-workspace-id]').waitFor();
  assert.equal(await frame.locator('main > div').count(), 0);
  await page.locator('#workspace-layers').getByRole('button', { name: 'Restore', exact: true }).click();
  await waitForSource(project, code => !/data-gl-workspace-id/.test(code));
  await shape.waitFor();
  assert.deepEqual(await shape.evaluate(measure), shapeStyle);
  await page.locator('#btn-interaction-preview').click();
  await frame.locator('html:not([data-glide-design-mode])').waitFor();
  await page.locator('#btn-interaction-preview').click();
  await frame.locator('html[data-glide-design-mode]').waitFor();
  assert.equal(await page.locator('#app-iframe').evaluate(el => el.clientHeight), 600);
  console.log('PASS: drawn coordinates, source-backed detach/reload/restore, preview mode, fixed viewport');

  await page.evaluate(() => { zoomCanvasTo(0.5); setTool('text'); });
  const zoomedFrame = await page.locator('#app-iframe').boundingBox();
  await page.mouse.click(zoomedFrame.x - 70, zoomedFrame.y + 30);
  await waitForSource(project, code => /false &&/.test(code) && /New text/.test(code));
  const outside = page.locator('[data-workspace-id]');
  await outside.waitFor();
  assert.equal(await frame.getByText('New text', { exact: true }).count(), 0);
  const textInput = page.getByRole('textbox', { name: 'Canvas object text', exact: true });
  await textInput.fill('Canvas note');
  await textInput.press('Tab');
  await waitForSource(project, code => /Canvas note/.test(code));
  await outside.filter({ hasText: 'Canvas note' }).waitFor();
  const destination = frame.locator('main');
  let lastPreviewNavigation = Date.now();
  const recordPreviewNavigation = previewFrame => { if (previewFrame.parentFrame()) lastPreviewNavigation = Date.now(); };
  page.on('framenavigated', recordPreviewNavigation);
  let destinationBounds = null;
  try {
    const deadline = Date.now() + 5000;
    while (!destinationBounds && Date.now() < deadline) {
      await page.waitForTimeout(100);
      const navigation = lastPreviewNavigation;
      if (Date.now() - navigation < 350) continue;
      const bounds = await destination.boundingBox({ timeout: 1000 });
      if (navigation === lastPreviewNavigation) destinationBounds = bounds;
    }
  } finally {
    page.off('framenavigated', recordPreviewNavigation);
  }
  const outsideBounds = await outside.boundingBox();
  assert.ok(outsideBounds && destinationBounds, 'Canvas note and drag destination must be visible after the preview reload');
  await page.mouse.move(outsideBounds.x + 5, outsideBounds.y + 5);
  await page.mouse.down();
  await page.mouse.move(destinationBounds.x + 180, destinationBounds.y + 90, { steps: 10 });
  await page.mouse.up();
  await waitForSource(project, code => !/data-gl-workspace-id/.test(code));
  const note = frame.getByText('Canvas note', { exact: true });
  await note.waitFor();
  await note.click();
  await page.waitForFunction(() => selectedElement && selectedElement.source && selectedSources.length === 1);
  await page.evaluate(() => triggerDelete());
  await waitForSource(project, code => !/Canvas note/.test(code));
  await note.waitFor({ state: 'detached' });
  let idleReloads = 0;
  const countReload = f => { if (f.parentFrame()) idleReloads++; };
  page.on('framenavigated', countReload);
  await page.waitForTimeout(750);
  page.off('framenavigated', countReload);
  assert.equal(idleReloads, 0, 'Idle editor must not continuously reload');
  console.log('PASS: outside text creation/edit, drag into frame, source deletion, and idle refresh stability');

  // A final runtime bound must not be dropped while persistence is pending.
  await shape.click();
  await page.evaluate(() => { isPendingPositionUpdate = true; });
  await shape.evaluate(el => { el.style.top = '75px'; });
  const shapeTop = await shape.evaluate(el => el.getBoundingClientRect().top);
  await page.waitForFunction(top => selectedRect && Math.abs(selectedRect.y - top) < 1, shapeTop);
  const outline = await page.locator('#selection-group rect').first().boundingBox();
  const actualShape = await shape.boundingBox();
  assert.ok(Math.abs(outline.y - actualShape.y) < 2, 'Selection outline must track the runtime element while a save is pending');
  await page.evaluate(() => { isPendingPositionUpdate = false; });
  await shape.evaluate((el, top) => { el.style.top = top; }, shapeStyle.top);

  const activeFile = await page.evaluate(() => currentFile);
  await shape.evaluate(el => {
    const source = el.getAttribute('data-gl-source');
    for (let i = 0; i < 20; i++) {
      window.parent.postMessage({ type: 'glide:element-hovered', source: 'Other.tsx:1:1' }, '*');
      window.parent.postMessage({ type: 'glide:element-selected', source }, '*');
    }
  });
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => currentFile), activeFile, 'Hover must not switch the source tree');
  console.log('PASS: selection alignment during persistence and stable source tree during cross-file hover');

  await page.evaluate(() => loadApp('/nested-selection'));
  const nestedTitle = frame.getByText('Nested title', { exact: true });
  const nestedParagraph = frame.getByText('Nested paragraph', { exact: true });
  const expectTag = tag => page.waitForFunction(tagName => document.getElementById('selected-tag').textContent === tagName, tag);
  await nestedTitle.click();
  await expectTag('<span>');
  const nestedSource = await nestedTitle.getAttribute('data-gl-source');
  const titleLayer = page.locator('.layer-item[data-source="' + nestedSource + '"]');
  const sectionSource = await frame.locator('section').getAttribute('data-gl-source');
  await page.locator('.layer-item[data-source="' + sectionSource + '"]').click();
  await expectTag('<section>');
  await nestedTitle.hover();
  await titleLayer.and(page.locator('.layer-item.hovered')).waitFor();
  await nestedTitle.click();
  await expectTag('<span>');
  await titleLayer.and(page.locator('.layer-item.active')).waitFor();
  await nestedTitle.dblclick();
  await frame.locator('h2 > span[contenteditable="plaintext-only"]').waitFor();
  await nestedTitle.press('Escape');
  const paragraphSource = await nestedParagraph.getAttribute('data-gl-source');
  const paragraphLayer = page.locator('.layer-item[data-source="' + paragraphSource + '"]');
  await paragraphLayer.click({ modifiers: ['Shift'] });
  await expectTag('<p>');
  assert.equal(await nestedTitle.getAttribute('data-glide-selected'), '', 'Shift-selecting a layer keeps the existing canvas selection');
  await paragraphLayer.click({ modifiers: ['Shift'] });
  await expectTag('<span>');
  assert.equal(await page.locator('#prop-text-content').inputValue(), 'Nested title');
  assert.deepEqual(await page.locator('.layer-item.active').evaluateAll(items => items.map(item => item.dataset.source)), [nestedSource]);
  assert.equal(await nestedParagraph.getAttribute('data-glide-selected'), null);
  const toggleProperties = page.locator('#toggle-right-sidebar');
  await toggleProperties.click();
  assert.equal(await page.locator('#glide-properties.collapsed').count(), 1);
  await toggleProperties.click();
  assert.equal(await page.locator('#glide-properties.collapsed').count(), 0);
  assert.equal(await page.locator('#selected-tag').textContent(), '<span>');

  const heading = frame.locator('h2');
  const headingSource = await heading.getAttribute('data-gl-source');
  await page.locator('.layer-item[data-source="' + headingSource + '"] .layer-caret').click();
  assert.equal(await titleLayer.count(), 0);
  await heading.evaluate(el => {
    el.style.marginTop = '60px';
    window.dispatchEvent(new Event('resize'));
  });
  const newTop = await nestedTitle.evaluate(el => el.getBoundingClientRect().top);
  await page.waitForFunction(top => Math.abs(selectedRect?.y - top) < 1, newTop);
  assert.equal(await titleLayer.count(), 0, 'A layout refresh leaves a manually collapsed ancestor closed');
  await nestedTitle.click();
  await titleLayer.and(page.locator('.layer-item.active')).waitFor();

  const distant = frame.getByText('Distant descendant', { exact: true });
  const distantSource = await distant.getAttribute('data-gl-source');
  assert.ok(await distant.evaluate(el => el.getBoundingClientRect().top > window.innerHeight));
  await page.locator('.layer-item[data-source="' + distantSource + '"]').click();
  await expectTag('<p>');
  assert.ok(await distant.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.hasAttribute('data-glide-selected') && rect.top >= 0 && rect.bottom <= window.innerHeight + 1;
  }), 'Selecting a deep layer brings it into view in the preview');

  const secondInstance = frame.getByText('Second nested instance', { exact: true });
  await secondInstance.hover();
  await page.locator('.layer-item.hovered .layer-name-text').filter({ hasText: 'Second nested instance' }).waitFor();
  await secondInstance.click();
  await expectTag('<h3>');
  const instanceSource = await secondInstance.getAttribute('data-gl-source');
  const instanceRows = page.locator('.layer-item[data-source="' + instanceSource + '"]');
  await instanceRows.nth(2).waitFor();
  assert.deepEqual(await instanceRows.locator('.layer-name-text').allTextContents(), [
    'First nested instance', 'Second nested instance', 'Third nested instance',
  ]);
  assert.equal(await instanceRows.nth(1).evaluate(row => row.classList.contains('active')), true);
  const thirdInstance = frame.getByText('Third nested instance', { exact: true });
  await instanceRows.nth(2).click();
  await frame.locator('h3[data-glide-selected]').filter({ hasText: 'Third nested instance' }).waitFor();
  assert.equal(await secondInstance.getAttribute('data-glide-selected'), null);
  assert.equal(await page.locator('#prop-text-content').inputValue(), 'Third nested instance');
  await instanceRows.nth(1).click({ modifiers: ['Shift'] });
  await frame.locator('h3[data-glide-selected]').filter({ hasText: 'Second nested instance' }).waitFor();
  assert.equal(await thirdInstance.getAttribute('data-glide-selected'), '');
  await page.waitForFunction(() => selectedRects.length === 2);
  await instanceRows.nth(2).click({ modifiers: ['Shift'] });
  await page.waitForFunction(() => selectedRects.length === 1);
  assert.equal(await page.locator('#prop-text-content').inputValue(), 'Second nested instance');
  await thirdInstance.evaluate(el => el.closest('aside').remove());
  await secondInstance.evaluate(el => el.closest('aside').remove());
  await page.waitForFunction(source => Array.from(document.querySelectorAll('.layer-item'))
    .filter(row => row.dataset.source === source).length === 1, instanceSource);
  assert.deepEqual(await instanceRows.locator('.layer-name-text').allTextContents(), ['First nested instance']);

  await page.locator('#canvas-container').evaluate(canvas => canvas.click());
  await expectTag('');
  await frame.locator('[data-glide-selected]').waitFor({ state: 'detached' });
  console.log('PASS: hover-to-click selection, DOM instances, layer reveal and scrolling, and properties after selection changes');

  await page.reload();
  await frame.locator('main').waitFor();
  fs.appendFileSync(path.join(project, 'App.tsx'), `\n['First instance', 'Second instance'].forEach(label => document.body.append(<p className="repeated">{label}</p>));\n`);
  const repeated = frame.locator('.repeated');
  await repeated.nth(1).waitFor();
  await repeated.nth(1).click();
  await page.waitForFunction(() => document.getElementById('source-mapping-error').textContent.includes('all 2 rendered instances'));
  await repeated.nth(1).evaluate(el => window.postMessage({ type: 'glide:select-element-by-id', id: el.getAttribute('data-gl-source') }, '*'));
  await page.waitForTimeout(100);
  assert.ok(await repeated.nth(1).evaluate(el => el.hasAttribute('data-glide-selected')), 'Source selection must retain the selected repeated DOM instance');
  console.log('PASS: shared-template warning and repeated instance selection');

  await build({ root: project, configFile: false, esbuild: { jsxFactory: 'h' }, plugins: [], logLevel: 'error' });
  production = await preview({ root: project, configFile: false, plugins: [], preview: { host: '127.0.0.1', port: 0 } });
  await page.goto(`http://127.0.0.1:${production.httpServer.address().port}`);
  const productionButton = page.getByRole('button', { name: 'Consumer button' });
  assert.deepEqual(await productionButton.evaluate(measure), edited, 'Layout must survive a production build without Glide');
  assert.equal(await productionButton.getAttribute('data-gl-source'), null);
  assert.deepEqual(outbound, []);
  assert.deepEqual(errors, []);
  console.log('PASS: pointer drag/resize, unmapped panel feedback, and production layout without Glide');

  await page.goto(origin + '/?editor=react');
  await page.locator('.connection-label[data-state="ready"]').waitFor();
  const reactFrame = page.frameLocator('iframe[title="App preview"]');
  const reactButton = reactFrame.getByRole('button', { name: 'Consumer button' });
  const reactLayer = page.getByRole('button', { name: 'Consumer button', exact: true });
  await reactButton.hover();
  await reactLayer.locator('..').and(page.locator('[data-hovered="true"]')).waitFor();
  await reactButton.click();
  await page.getByRole('button', { name: 'Consumer button', exact: true, pressed: true }).waitFor();
  const reactWidth = page.getByRole('textbox', { name: 'Width', exact: true });
  const padding = page.getByRole('textbox', { name: 'Top padding', exact: true });
  const originalWidth = await reactWidth.inputValue();
  await reactWidth.fill('-3');
  await reactWidth.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Enter a non-negative pixel value.' }).waitFor();
  assert.equal(await reactWidth.inputValue(), originalWidth, 'An invalid edit returns to the live value');
  await reactWidth.fill('320');
  await reactWidth.press('Enter');
  await waitForSource(project, code => /width:\s*['"]320px['"]/.test(code));
  await reactFrame.locator('button[style*="width: 320px"]').waitFor();
  await padding.fill('18');
  await padding.press('Enter');
  await waitForSource(project, code => /paddingTop:\s*['"]18px['"]/.test(code));
  await reactFrame.locator('button[style*="padding-top: 18px"]').waitFor();
  await page.getByRole('button', { name: 'Consumer button', exact: true, pressed: true }).waitFor();
  assert.deepEqual(outbound, []);
  assert.deepEqual(errors, []);
  console.log('PASS: packaged Astryx React editor, canvas selection, and sequential source edits after reload');

  await page.getByRole('combobox', { name: 'Display', exact: true }).click();
  await page.getByRole('option', { name: 'Flex', exact: true }).click();
  await waitForSource(project, code => /display:\s*['"]flex['"]/.test(code));
  await reactFrame.locator('button[style*="display: flex"]').waitFor();
  await page.getByRole('group', { name: 'Direction', exact: true })
    .getByRole('button', { name: 'Vertical', exact: true }).click();
  await reactFrame.locator('button[style*="flex-direction: column"]').waitFor();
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
    await reactFrame.locator(`button[style*="${style}"]`).waitFor();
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
  const wrapper = layoutFixture.locator('div[style*="display: flex"]');
  await wrapper.locator(':scope > p').nth(1).waitFor();
  assert.deepEqual(await wrapper.locator(':scope > p').allTextContents(), ['Alpha layer', 'Beta layer']);
  await wrapper.and(layoutFixture.locator('[data-glide-selected]')).waitFor();
  await waitForSource(project, code => /<div\s+style=\{\{[^}]*display:\s*['"]flex['"][\s\S]*<p>Alpha layer<\/p><p>Beta layer<\/p>/.test(code));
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
  await layoutFixture.and(reactFrame.locator('section[style*="display: flex"]')).waitFor();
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
  await resizeTarget.and(reactFrame.locator('[style*="flex: 1 1 0px"]')).waitFor();
  assert.equal(await resizeTarget.evaluate(el => el.offsetWidth), 248);
  await chooseSize('Height', 'Fill');
  await resizeTarget.and(reactFrame.locator('[style*="height: stretch"], [style*="height: 100%"]')).waitFor();
  assert.equal(await resizeTarget.evaluate(el => el.offsetHeight), 140);
  await chooseSize('Width', 'Hug');
  await resizeTarget.and(reactFrame.locator('[style*="width: fit-content"]')).waitFor();
  const huggedWidth = await resizeTarget.evaluate(el => el.offsetWidth);
  assert.ok(huggedWidth > 0 && huggedWidth < 100);
  assert.equal(await resizeTarget.evaluate(el => el.offsetHeight), 140);
  await chooseSize('Width', 'Fixed');
  const fixedWidth = page.getByRole('textbox', { name: 'Width', exact: true });
  await fixedWidth.fill('120');
  await fixedWidth.press('Enter');
  await resizeTarget.and(reactFrame.locator('[style*="width: 120px"]')).waitFor();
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
  await waitForSource(project, code => /direct-edit-fixture[^>]*width:\s*['"]160px['"]/.test(code));
  await direct.and(reactFrame.locator('[style*="height: 60px"]')).waitFor();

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
  const review = page.getByRole('button', { name: 'Review changes', exact: true });
  const diff = page.getByRole('dialog', { name: 'Source changes', exact: true });
  await reactWidth.fill('210');
  await reactWidth.press('Enter');
  await direct.and(reactFrame.locator('[style*="width: 210px"]')).waitFor();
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
  await diff.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await diff.waitFor({ state: 'hidden' });
  await page.setViewportSize(editorViewport);
  await direct.filter({ hasText: /^Edited on the canvas$/ }).waitFor();
  await direct.and(reactFrame.locator('[style*="width: 160px"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);

  await reactWidth.fill('205');
  await reactWidth.press('Enter');
  await editCanvasText('Save both edits');
  await review.click();
  await diff.getByText(/Save both edits/).first().waitFor();
  const applyStaging = diff.getByRole('button', { name: 'Apply changes', exact: true });
  await applyStaging.click();
  await diff.waitFor({ state: 'hidden' });
  await waitForSource(project, code => /direct-edit-fixture[^>]*width:\s*['"]205px['"][^>]*>Save both edits<\/p>/.test(code));
  await direct.filter({ hasText: /^Save both edits$/ }).waitFor();
  await mode.selectOption('instant');
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await direct.filter({ hasText: /^Edited on the canvas$/ }).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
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
  const x = movingBox.x + movingBox.width / 2;
  const y = movingBox.y + movingBox.height / 2;
  const moveX = x + (guideX - startX) * guideScale - 3;
  const snapGuide = page.locator('.glide-canvas-snap-guide[data-axis="x"]');
  async function dragBodyToGuide() {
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
  await direct.and(reactFrame.locator('[style]:not([style*="translate"])')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  await dragBodyToGuide();
  await page.mouse.up();
  await waitForSource(project, code => /direct-edit-fixture[^>]*translate:\s*['"]/.test(code));
  await direct.and(reactFrame.locator('[style*="translate:"]')).waitFor();
  assert.ok(Math.abs(await direct.evaluate(element => element.getBoundingClientRect().left) - guideX) <= 1);
  await guide.focus();
  await page.keyboard.press('Delete');
  await guide.waitFor({ state: 'detached' });
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await direct.and(reactFrame.locator('[style]:not([style*="translate"])')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  assert.deepEqual(errors, []);
  console.log('PASS: dragging the element body snaps to guides, supports Escape, and saves one undoable move');

  await layersPanel.getByRole('button', { name: 'Edited on the canvas', exact: true }).click();
  await moveBorder.waitFor();
  const borderBox = await moveBorder.boundingBox();
  assert.ok(borderBox);
  const borderX = borderBox.x + borderBox.width / 4;
  const borderY = borderBox.y + 3;
  assert.ok(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('glide-canvas-move-border'),
    { x: borderX, y: borderY }));
  await page.mouse.move(borderX, borderY);
  await page.mouse.down();
  await page.mouse.move(borderX + 24, borderY, { steps: 5 });
  await direct.and(reactFrame.locator('[style*="translate:"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeStaging);
  await page.mouse.up();
  await waitForSource(project, code => /direct-edit-fixture[^>]*translate:\s*['"]/.test(code));
  await direct.and(reactFrame.locator('[style*="translate:"]')).waitFor();
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await direct.and(reactFrame.locator('[style]:not([style*="translate"])')).waitFor();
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
  await sourceContainer.locator(':scope > div:first-child[style*="position: absolute"]').waitFor();
  const absoluteRect = await card.evaluate(node => node.getBoundingClientRect().toJSON());
  assert.ok(Math.abs(absoluteRect.x - initial.x - 28) <= 2 && Math.abs(absoluteRect.y - initial.y - 14) <= 2);
  const absoluteSource = fs.readFileSync(appFile, 'utf8');
  await moveMode.click();
  await page.getByRole('option', { name: 'Auto move', exact: true }).click();
  await dragLayoutCard(sourceContainer.getByText('Stay in place', { exact: true }), .8);
  await page.mouse.up();
  await sourceContainer.locator(':scope > div:nth-child(2)[style*="position: static"]').filter({ hasText: 'Move this card' }).waitFor();
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await sourceContainer.locator(':scope > div:first-child[style*="position: absolute"]').waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), absoluteSource);
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await sourceContainer.locator(':scope > div:first-child:not([style*="position: absolute"])').filter({ hasText: 'Move this card' }).waitFor();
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
  await page.getByRole('option', { name: '.inspector-test-grid · Base · inspector.css' }).click();
  const columns = page.getByRole('textbox', { name: 'Columns', exact: true });
  await columns.and(page.locator('input[value="repeat(3, 1fr)"]')).waitFor();
  await columns.fill('2');
  await columns.press('Enter');
  await waitForSource(project, css => css.includes('repeat(2, minmax(0, 1fr))'), 'inspector.css');
  assert.match(fs.readFileSync(inspectorCss, 'utf8'), /max-width: 600px\) \{\s*\.inspector-test-grid \{ grid-template-columns: 1fr;/);
  await cssSource.click();
  await page.getByRole('option', { name: '.inspector-test-grid · (max-width: 600px) · inspector.css' }).click();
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
  await renderedFirst.and(reactFrame.locator('button[style*="border-style: dashed"]')).waitFor();
  const lineHeight = page.getByRole('textbox', { name: 'Line height', exact: true });
  await lineHeight.fill('1.4');
  await lineHeight.press('Enter');
  await waitForSource(project, code => /lineHeight:\s*['"]1\.4['"]/.test(code));
  await renderedFirst.and(reactFrame.locator('button[style*="line-height: 1.4"]')).waitFor();
  await page.getByRole('textbox', { name: 'Text content', exact: true }).fill('Inspector edited');
  await page.getByRole('button', { name: 'Apply text', exact: true }).click();
  await inspectorGrid.getByRole('button', { name: 'Inspector edited', exact: true }).waitFor();
  await waitForSource(project, code => code.includes('>Inspector edited</button>'));
  await page.getByText('Build shadow', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Shadow X', exact: true }).fill('-3');
  await page.getByRole('button', { name: 'Apply shadow', exact: true }).click();
  await waitForSource(project, code => /boxShadow:\s*['"]-3px 4px 12px 0px/.test(code));
  await renderedFirst.and(reactFrame.locator('button[style*="box-shadow:"]')).waitFor();
  console.log('PASS: inspector writes border style, unitless line height, literal text, and shadow controls');

  const beforeBatch = fs.readFileSync(appFile, 'utf8');
  await firstChip.click();
  await secondChip.click({ modifiers: ['Shift'] });
  const batchFill = page.getByRole('region', { name: 'Shared appearance' }).getByRole('textbox', { name: 'Fill', exact: true });
  assert.equal(await batchFill.inputValue(), 'Mixed');
  await batchFill.fill('#117766');
  await batchFill.press('Enter');
  for (const chip of [renderedFirst, renderedSecond]) {
    await chip.and(reactFrame.locator('button[style*="background-color: rgb(17, 119, 102)"]')).waitFor();
  }
  await tools.getByRole('button', { name: 'Undo', exact: true }).click();
  await renderedSecond.and(reactFrame.locator('button[style*="background-color: rgb(51, 51, 51)"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch, 'One undo restores both selected layers');
  assert.deepEqual(errors, []);
  console.log('PASS: right-panel inline reset follows CSS and one undo restores a two-layer edit');
  await firstChip.click();
  await secondChip.click({ modifiers: ['Shift'] });
  await batchFill.waitFor();
  await mode.selectOption('staged');
  await batchFill.fill('#aa3300');
  await batchFill.press('Enter');
  for (const chip of [renderedFirst, renderedSecond]) {
    await chip.and(reactFrame.locator('button[style*="background-color: rgb(170, 51, 0)"]')).waitFor();
  }
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch);
  await review.click();
  await diff.getByRole('button', { name: 'Apply changes', exact: true }).waitFor();
  await diff.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await diff.waitFor({ state: 'hidden' });
  await renderedSecond.and(reactFrame.locator('button[style*="background-color: rgb(51, 51, 51)"]')).waitFor();
  assert.equal(fs.readFileSync(appFile, 'utf8'), beforeBatch);
  console.log('PASS: staged two-layer changes preview together and discard without touching source');





} finally {
  await browser?.close();
  if (cli && cli.exitCode === null) { cli.kill(); await new Promise(resolve => cli.once('exit', resolve)); }
  await vite?.close();
  if (production) await new Promise(resolve => production.httpServer.close(resolve));
  // Keep the isolated consumer for inspecting failures; it never uses workspace links.
  console.log(`Consumer fixture: ${temp}`);
}
