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
async function waitForSource(project, predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (predicate(fs.readFileSync(path.join(project, 'App.tsx'), 'utf8'))) return;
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
  await page.getByRole('combobox', { name: 'Direction', exact: true }).click();
  await page.getByRole('option', { name: 'Vertical', exact: true }).click();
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
} finally {
  await browser?.close();
  if (cli && cli.exitCode === null) { cli.kill(); await new Promise(resolve => cli.once('exit', resolve)); }
  await vite?.close();
  if (production) await new Promise(resolve => production.httpServer.close(resolve));
  // Keep the isolated consumer for inspecting failures; it never uses workspace links.
  console.log(`Consumer fixture: ${temp}`);
}
