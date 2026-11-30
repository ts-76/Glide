import { getRequestListener } from '@hono/node-server';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer, Server, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from 'http';
import type { Duplex } from 'stream';
import * as fs from 'fs';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { getEditorHTML } from '@srivarsank/overlay';
import { buildComponentTree, GlideConfig, DEFAULT_CONFIG, loadTailwindTheme, buildBridgeScript, MAX_STAGED_OPERATIONS } from '@srivarsank/core';
import * as path from 'path';
import chokidar from 'chokidar';
import { parseJSXElements } from '@srivarsank/ast-writer';
import { createAnnotationRoutes } from './annotation-routes.js';
import { AnnotationStore } from './annotation-store.js';
import { HistoryStore } from './history-manager.js';
import { MutationService, contentDigest, type MutationOperation } from './mutation-service.js';
import { ProjectPaths } from './project-paths.js';
import { trustedRequest, validateMessage } from './session-security.js';
import { getEditorAsset } from './editor-assets.js';
import { maintainRegistryFile } from './registry-file.js';
import type { EditCallback, EditChange } from '@srivarsank/core';

function findProjectEntryFile(projectDir: string): string | null {
  try {
    const regPath = path.join(projectDir, 'glide-components.json');
    if (fs.existsSync(regPath)) {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
      if (reg && reg.buckets && reg.buckets.length > 0 && reg.buckets[0].file) {
        if (fs.existsSync(reg.buckets[0].file)) {
          return reg.buckets[0].file;
        }
      }
    }
  } catch {}

  const candidates = [
    'src/App.tsx',
    'src/App.jsx',
    'src/App.vue',
    'src/App.svelte',
    'src/routes/+page.svelte',
    'src/pages/index.astro',
    'src/main.tsx',
    'src/main.jsx',
    'src/index.tsx',
    'src/index.jsx',
    'index.html'
  ];

  for (const rel of candidates) {
    const full = path.resolve(projectDir, rel);
    if (fs.existsSync(full)) {
      return full;
    }
  }

  return null;
}

// The bridge the Vite plugin puts in the page, for the pages the proxy serves.
export function buildGlideBridgeInlineScript(cfg: GlideConfig): string {
  const script = buildBridgeScript(cfg.sourceAttribute || 'data-gl-source', cfg.hoverAttribute || 'data-glide-hover',
    cfg.selectedAttribute || 'data-glide-selected', cfg.snapThresholdPx ?? DEFAULT_CONFIG.snapThresholdPx);
  return `<script data-glide-bridge="1">${script.replace(/<\/script/gi, '<\\/script')}</script>`;
}

/**
 * Proxy a request from the Glide editor to the user's dev server.
 * For HTML responses, inject the Glide bridge script before </head>.
 * For all other assets, pipe through unchanged.
 */
function proxyToDevServer(
  targetPort: number,
  proxyPath: string,
  req: any,
  res: any,
  { bridgeScript, isolatedPreview, variesByDestination }: {
    bridgeScript: string;
    isolatedPreview: boolean;
    variesByDestination: boolean;
  },
  useFallback = false
): void {
  const hostname = useFallback ? '127.0.0.1' : 'localhost';
  const options = {
    hostname,
    port: targetPort,
    path: proxyPath,
    method: req.method || 'GET',
    headers: {
      ...req.headers,
      host: `${hostname}:${targetPort}`,
    },
  };
  // Remove encoding so we get raw bytes (easier to inject text)
  delete options.headers['accept-encoding'];

  const proxyReq = httpRequest(options, (proxyRes) => {
    const contentType = proxyRes.headers['content-type'] || '';
    const isHTML = contentType.includes('text/html');

    // Strip framing headers so the iframe can load us
    const outHeaders: Record<string, any> = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      const lk = k.toLowerCase();
      if (lk === 'x-frame-options') continue;
      if (lk === 'content-security-policy' || lk === 'content-security-policy-report-only') {
        // strip frame-ancestors directive
        const filtered = String(v).split(';')
          .map(d => d.trim())
          .filter(d => !d.toLowerCase().startsWith('frame-ancestors'))
          .join('; ');
        outHeaders[k] = filtered;
        continue;
      }
      if (lk === 'content-length' && isHTML) continue; // we'll change length
      outHeaders[k] = v;
    }
    if (variesByDestination && outHeaders.vary !== '*') {
      outHeaders.vary = [outHeaders.vary, 'Sec-Fetch-Dest'].filter(Boolean).join(', ');
    }

    if (isHTML) {
      // Buffer HTML so we can inject
      const chunks: Buffer[] = [];
      proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      proxyRes.on('end', () => {
        let html = Buffer.concat(chunks).toString('utf-8');
        // Replace absolute target server URLs with proxy base
        const absTargetPattern = new RegExp(`http://(?:localhost|127\\.0\\.0\\.1):${targetPort}/`, 'g');
        html = html.replace(absTargetPattern, '/__glide_proxy__/');

        // On a separate preview origin, root-relative paths already reach the
        // dev server. Preserve the authored values for client-side hydration.
        if (!isolatedPreview) {
          html = html
            .replace(/(src|href|action)="(?!\/\/)\//g, '$1="/__glide_proxy__/')
            .replace(/(src|href|action)='\/(?!\/)/g, "$1='/__glide_proxy__/");
        }
        // Rewrite Vite/Astro HMR WebSocket to point at actual dev server port
        html = html.replace(
          /new WebSocket\(['"]ws:\/\/(?:localhost|127\.0\.0\.1):\d+/g,
          `new WebSocket('ws://localhost:${targetPort}`
        );
        // Inject bridge before </head> (or at top of <body> as fallback)
        // Replacer functions insert the script literally; a replacement string would expand `$&` and `$'`.
        if (html.includes('</head>')) {
          html = html.replace('</head>', () => bridgeScript + '</head>');
        } else if (html.includes('<body')) {
          html = html.replace(/<body([^>]*)>/, (_tag, attributes) => `<body${attributes}>${bridgeScript}`);
        } else {
          html = bridgeScript + html;
        }
        outHeaders['content-type'] = 'text/html; charset=utf-8';
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        res.end(html, 'utf-8');
      });
    } else {
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      proxyRes.pipe(res);
    }
  });

  proxyReq.on('error', (err: any) => {
    if (!useFallback && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
      console.log(`[Glide Proxy] Retrying connection to dev server via 127.0.0.1:${targetPort}...`);
      return proxyToDevServer(targetPort, proxyPath, req, res, { bridgeScript, isolatedPreview, variesByDestination }, true);
    }
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('[Glide Proxy] Could not reach dev server: ' + err.message
      + '\n\nStart the dev server of your app. If it uses a different port, type its address (for example http://localhost:4321) in the URL field of the editor and press Enter.');
  });

  if (req.readable) req.pipe(proxyReq); else proxyReq.end();
}

/**
 * Glide's own socket is the editor's: path `/` with no subprotocol. Vite's HMR
 * client also connects to the page's host (the editor port) at its HMR base,
 * asking for the `vite-hmr` or `vite-ping` subprotocol, so those and sockets on
 * any other path belong to the dev server.
 */
export function isDevServerUpgrade(req: IncomingMessage): boolean {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname !== '/') return true;
  const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(p => p.trim());
  return protocols.includes('vite-hmr') || protocols.includes('vite-ping');
}

function rawResponseHead(statusLine: string, rawHeaders: string[]): string {
  const lines = [statusLine];
  for (let i = 0; i < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  return lines.join('\r\n') + '\r\n\r\n';
}

/**
 * Proxy a WebSocket upgrade to the user's dev server and pipe both sockets
 * together. Without this the HMR socket reaches Glide's server, which drops it,
 * and Vite's client reloads the preview every time it reconnects.
 */
function proxyUpgradeToDevServer(
  targetPort: number,
  proxyPath: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  openSockets: Set<Duplex>
): void {
  let proxyReq: ClientRequest | undefined;
  let upstream: Duplex | undefined;
  const close = () => {
    openSockets.delete(socket);
    proxyReq?.destroy();
    upstream?.destroy();
    socket.destroy();
  };
  openSockets.add(socket);
  socket.on('error', close);
  socket.on('close', close);

  const connect = (hostname: string) => {
    proxyReq = httpRequest({
      hostname,
      port: targetPort,
      path: proxyPath,
      method: 'GET',
      headers: { ...req.headers, host: `${hostname}:${targetPort}` },
    });
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      upstream = proxySocket;
      proxySocket.on('error', close);
      proxySocket.on('close', close);
      socket.write(rawResponseHead('HTTP/1.1 101 Switching Protocols', proxyRes.rawHeaders));
      if (proxyHead.length) socket.write(proxyHead);
      if (head.length) proxySocket.write(head);
      proxySocket.pipe(socket).pipe(proxySocket);
    });
    // The dev server refused the upgrade (bad token, unknown path): relay its answer.
    proxyReq.on('response', (proxyRes) => {
      socket.write(rawResponseHead(`HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}`, proxyRes.rawHeaders));
      proxyRes.pipe(socket);
    });
    proxyReq.on('error', (err: any) => {
      if (hostname === 'localhost' && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) connect('127.0.0.1');
      else close();
    });
    proxyReq.end();
  };
  connect('localhost');
}

export type { EditCallback, EditChange, EditMessage } from '@srivarsank/core';

/** `127.0.0.1:5173` or `[::1]:5173`: a loopback address written as an IP, not as a name. */
function loopbackLiteral(host: string | undefined): boolean {
  return /^(127\.0\.0\.1|\[::1\]):\d+$/.test(host || '');
}

function normalizePathKey(filePath: string): string {
  return path.resolve(filePath).replace(/\\/g, '/').toLowerCase();
}

/**
 * The editor saves text on every keystroke. Keystrokes in one word of one element share a key, so
 * history merges them into one undo step; the first letter of the next word starts a new step.
 */
export function typingStep(operations: MutationOperation[]): { squashKey?: string } {
  const [op] = operations;
  if (operations.length !== 1 || op.change?.type !== 'text' || typeof op.change.value !== 'string') return {};
  const words = op.change.value.trimEnd().split(/\s+/).length;
  return { squashKey: `text:${op.filePath}:${op.line}:${op.column}:${words}` };
}

export class GlideServer {
  private sessionToken = randomBytes(32).toString('hex');
  private authenticated = new WeakSet<WebSocket>();
  private wss: WebSocketServer | null = null;
  private server: Server | null = null;
  private port: number;
  private targetPort: number;
  private config: GlideConfig;
  private editCallbacks: EditCallback[] = [];
  private projectPaths: ProjectPaths;
  private mutations: MutationService;
  private history = new HistoryStore();
  private notifiedTransactions = new Set<string>();
  private fileGenerations = new Map<string, number>();
  private watcher: any = null;
  private lastSelfWrites = new Map<string, string>();
  private proxiedSockets = new Set<Duplex>();
  /** Set by attach(): a dev server that serves Glide alongside the app, with no proxy. */
  private hosted: { httpServer: Server; onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void } | null = null;
  private requestHandler: ((req: IncomingMessage, res: ServerResponse, next?: () => void) => void) | null = null;
  private stopRegistry: (() => Promise<void>) | null = null;

  public recordSelfWrite(filePath: string) {
    const normPath = normalizePathKey(filePath);
    if (fs.existsSync(filePath)) this.lastSelfWrites.set(normPath, contentDigest(fs.readFileSync(filePath, 'utf8')));
    this.fileGenerations.set(normPath, (this.fileGenerations.get(normPath) || 0) + 1);
  }

  public broadcast(msg: string | object) {
    if (!this.wss || !this.wss.clients) return;
    const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN && this.authenticated.has(client)) {
        client.send(data);
      }
    }
  }

  constructor(port = 7777, targetPort = 5173, config: GlideConfig = DEFAULT_CONFIG, projectRoot = process.cwd()) {
    this.projectPaths = new ProjectPaths(projectRoot);
    this.mutations = new MutationService(this.projectPaths.root, { onPersist: (diffs, operations) => {
      if (!diffs.length) return;
      this.history.push({ description: 'Apply source changes', diffs, ...typingStep(operations) });
      for (const diff of diffs) this.recordSelfWrite(diff.file);
      if (operations.some(operation => operation.change.type === 'replace-source')) {
        this.broadcast({ type: 'annotation-source-changed', files: diffs.map(diff => diff.file) });
        this.broadcast({ type: 'HISTORY_UPDATE', ...this.history.getState() });
      }
    } });
    this.port = port;
    this.targetPort = targetPort;
    this.config = {
      ...config,
      port,
      targetPort
    };
  }

  /**
   * Serve Glide from an existing dev server instead of its own port: the editor at
   * /__glide/, its assets, and the editor socket at /__glide/ws. The dev server keeps
   * serving the app, so the preview loads it directly and its HMR socket is untouched.
   * Returns middleware for every other request to fall through.
   */
  public async attach(httpServer: Server): Promise<(req: IncomingMessage, res: ServerResponse, next: () => void) => void> {
    this.hosted = { httpServer };
    await this.start();
    // The glide command writes the component registry itself; attached, nothing else would.
    this.stopRegistry = maintainRegistryFile(this.projectPaths.root, () => {});
    return (req, res, next) => this.requestHandler!(req, res, next);
  }

  /**
   * Local editors answer on the loopback IP and render the preview from "localhost".
   * A remoteAccess configuration uses its explicitly configured hosts and origins.
   */
  private isolated(): boolean {
    return !this.config.remoteAccess;
  }

  private servedPort(): number {
    const address = (this.hosted?.httpServer ?? this.server)?.address();
    return address && typeof address === 'object' ? address.port : this.port;
  }

  public start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.history.setLimit(this.config.historyLimit);
        const bridgeScript = this.hosted ? '' : buildGlideBridgeInlineScript(this.config);
        const mcpToken = process.env.GLIDE_MCP_TOKEN || randomBytes(32).toString('hex');
        const storageBase = process.env.GLIDE_ANNOTATION_STATE_DIR
          || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'glide', 'annotations');
        const stateDirectory = path.join(storageBase, contentDigest(this.projectPaths.root).slice(0, 24));
        let annotationListener: ReturnType<typeof getRequestListener> | undefined;
        try {
          fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
          const routes = createAnnotationRoutes({
            store: new AnnotationStore(this.projectPaths.root, this.mutations, stateDirectory),
            editorToken: this.sessionToken,
            mcpToken,
          });
          annotationListener = getRequestListener(routes.fetch);
        } catch {
          console.warn('[Glide] Annotation storage could not be opened.');
        }

        this.requestHandler = (req, res, next) => {
          const url = req.url || '/';
          const requestUrl = new URL(url, 'http://localhost');
          const pathname = requestUrl.pathname;
          // Attached, Glide answers only its own paths; the dev server handles the rest.
          if (this.hosted && next && !pathname.startsWith('/__glide/') && pathname !== '/__glide'
            && !pathname.startsWith('/__glide_assets__/')) {
            next();
            return;
          }
          const port = this.servedPort();
          if (!trustedRequest(req, port, this.config.remoteAccess)) {
            res.writeHead(403);
            res.end('Request origin or host is not allowed.');
            return;
          }
          const editorHost = !this.isolated() || loopbackLiteral(req.headers.host);
          if (pathname === '/__glide/api/annotations' || pathname === '/__glide/mcp') {
            if (!editorHost || !annotationListener) {
              res.writeHead(404);
              res.end('Not found.');
            } else void annotationListener(req, res);
            return;
          }
          if (pathname.startsWith('/__glide_assets__/') && (this.hosted || editorHost)) {
            try {
              const asset = getEditorAsset(pathname);
              res.writeHead(asset ? 200 : 404, {
                'Content-Type': asset?.contentType || 'text/plain',
                'X-Content-Type-Options': 'nosniff',
              });
              res.end(asset?.body || 'Editor asset not found.');
            } catch {
              res.writeHead(500);
              res.end('Editor asset is missing. Reinstall Glide.');
            }
            return;
          }

          // ── Editor shell: '/' on Glide's own server, '/__glide/' when attached ──
          const shell = this.hosted ? ['/__glide', '/__glide/', '/__glide/index.html'] : ['/', '/index.html'];
          const isolatedPreview = !this.hosted && !editorHost;
          const isShellPath = shell.includes(pathname);
          // Keep direct visits to localhost redirecting to the editor while
          // allowing links and forms in the preview to navigate to the app root.
          const isPreviewRoot = isolatedPreview && isShellPath && req.headers['sec-fetch-dest'] === 'iframe';
          if (isShellPath && !isPreviewRoot) {
            if (!editorHost) {
              // Asked for by name ("localhost"): send the browser to the address this connection arrived on.
              const local = (req.socket.localAddress || '127.0.0.1').replace(/^::ffff:/, '');
              const address = local.includes(':') ? '[::1]' : '127.0.0.1';
              const scheme = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
              const editorPath = this.hosted ? '/__glide/' : '/';
              res.writeHead(302, { Location: `${scheme}://${address}:${port}${editorPath}${requestUrl.search}`, 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
              'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-store',
              'Cross-Origin-Resource-Policy': 'same-origin' });
            const previewOrigin = !this.hosted && this.isolated() ? `http://localhost:${port}` : undefined;
            res.end(getEditorHTML(this.config, this.sessionToken, { hosted: !!this.hosted, previewOrigin,
              annotationsUrl: annotationListener ? '/__glide/api/annotations' : undefined }));
            return;
          }
          // Keep every upstream response, including fallback asset paths, off the editor origin.
          if (this.hosted || (this.isolated() && editorHost)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found.');
            return;
          }

          // The prefixed URL opens the preview. From there, authored links can
          // visit unprefixed pages on the preview origin and still use the bridge.
          const isPrefixed = url.startsWith('/__glide_proxy__');
          const proxyPath = isPrefixed ? url.slice('/__glide_proxy__'.length) || '/' : url;
          proxyToDevServer(this.targetPort, proxyPath, req, res, {
            bridgeScript: isPrefixed || isolatedPreview ? bridgeScript : '',
            isolatedPreview,
            variesByDestination: isPreviewRoot,
          });
        };
        if (!this.hosted) this.server = createServer((req, res) => this.requestHandler!(req, res));


        // Start file watcher for drift detection
        const srcPath = this.projectPaths.root;
        this.watcher = chokidar.watch(srcPath, {
          persistent: true,
          followSymlinks: false,
          // Native Windows watching can abort Node during atomic source replacement.
          usePolling: process.platform === 'win32',
          interval: 200,
          ignored: [
            '**/node_modules/**',
            '**/.git/**',
            '**/dist/**',
            '**/build/**',
            '**/.next/**',
            '**/.svelte-kit/**',
            '**/.nuxt/**'
          ]
        });
        this.watcher.on('change', (filePath: string) => {
          const normPath = normalizePathKey(filePath);
          const lastWrite = this.lastSelfWrites.get(normPath);
          if (lastWrite && fs.existsSync(filePath) && contentDigest(fs.readFileSync(filePath, 'utf8')) === lastWrite) {
            console.log(`[Glide] Ignoring self-write change event on ${normPath}`);
            return;
          }
          this.fileGenerations.set(normPath, (this.fileGenerations.get(normPath) || 0) + 1);
          console.log(`[Glide] File drift detected on ${normPath}, bumping generation counter to ${this.fileGenerations.get(normPath)}`);

          // Bidirectional sync: parse JSX elements on drift and broadcast scene_update to overlay
          try {
            if (fs.existsSync(filePath)) {
              const ext = path.extname(filePath).toLowerCase();
              if (ext === '.css') this.broadcast({ type: 'style-file-changed', file: filePath });
              if (['.tsx', '.jsx', '.js', '.ts'].includes(ext)) {
                const code = fs.readFileSync(filePath, 'utf-8');
                const elements = parseJSXElements(code, filePath);
                this.broadcast({
                  type: 'scene_update',
                  file: filePath,
                  elements,
                  generation: this.fileGenerations.get(normPath) || 0
                });

                // Proactively update component tree if valid
                try {
                  const tree = buildComponentTree(code, filePath);
                  this.broadcast({
                    type: 'tree',
                    file: filePath,
                    tree,
                    workspaceObjects: this.mutations.workspaceObjects(code, filePath),
                    digest: contentDigest(code),
                    generation: this.fileGenerations.get(normPath) || 0
                  });
                } catch {}
              }
            }
          } catch (err) {
            console.warn('[Glide] Failed to parse JSX elements on external drift:', err);
          }
        });
        this.watcher.on('error', (err: any) => {
          console.error('[Glide Watcher] Watcher error:', err);
        });

        if (this.hosted) {
          // Share the dev server: take upgrades on /__glide/ws only, leaving its HMR socket alone.
          const wss = this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
          this.hosted.onUpgrade = (req, socket, head) => {
            if (new URL(req.url || '/', 'http://localhost').pathname !== '/__glide/ws') return;
            if (!trustedRequest(req, this.servedPort(), this.config.remoteAccess)) { socket.destroy(); return; }
            // The app's origin ("localhost") gets no editor socket, even with a token.
            if (this.isolated() && !loopbackLiteral(req.headers.host)) { socket.destroy(); return; }
            wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
          };
          this.hosted.httpServer.on('upgrade', this.hosted.onUpgrade);
        } else {
          this.wss = new WebSocketServer({
            noServer: true, maxPayload: 256 * 1024,
          });
          // ── WebSocket routing: the editor's socket, or the dev server's (HMR) ──
          this.server!.on('upgrade', (req, socket, head) => {
            const devServerUpgrade = isDevServerUpgrade(req);
            const wrongHost = this.isolated() && loopbackLiteral(req.headers.host) === devServerUpgrade;
            if (wrongHost || !trustedRequest(req, this.servedPort(), this.config.remoteAccess)) {
              socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
              return;
            }
            if (!devServerUpgrade) {
              this.wss?.handleUpgrade(req, socket, head, ws => this.wss?.emit('connection', ws, req));
              return;
            }
            const url = req.url || '/';
            const proxyPath = url.startsWith('/__glide_proxy__') ? url.slice('/__glide_proxy__'.length) || '/' : url;
            proxyUpgradeToDevServer(this.targetPort, proxyPath, req, socket, head, this.proxiedSockets);
          });
        }

        this.wss.on('connection', (ws: WebSocket) => {
          ws.on('error', (err) => {
            console.error('[Glide WS] Client connection error:', err);
          });
          const timer = setTimeout(() => { if (!this.authenticated.has(ws)) ws.close(1008, 'Session handshake required.'); }, 5000);
          timer.unref();
          ws.on('close', () => clearTimeout(timer));


          ws.on('message', async (data: string) => {
            try {
              const message = JSON.parse(data);
              validateMessage(message);
              if (!this.authenticated.has(ws)) {
                const token = typeof message.token === 'string' ? Buffer.from(message.token) : Buffer.alloc(0);
                const expected = Buffer.from(this.sessionToken);
                if (message.type !== 'hello' || token.length !== expected.length || !timingSafeEqual(token, expected)) {
                  ws.send(JSON.stringify({ type: 'status', success: false, error: 'UNAUTHORIZED: Session handshake required.' }));
                  ws.close(1008, 'Session handshake required.');
                  return;
                }
                this.authenticated.add(ws);
                clearTimeout(timer);
                // The editor writes inline styles by default when the project cannot render a Tailwind class.
                ws.send(JSON.stringify({ type: 'authenticated', success: true, tailwind: loadTailwindTheme(this.projectPaths.root).version !== null }));
                return;
              }

              if (['edit', 'batch-edit', 'insert', 'reorder', 'reparent', 'group', 'ungroup', 'arrange'].includes(message.type)) {
                await this.handleSourceMutation(ws, message);
                return;
              }

              if (message.type === 'preview-batch') {
                const { requestId, edits } = message;
                if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) return;
                const result = Array.isArray(edits) && edits.length > 0 && edits.length <= MAX_STAGED_OPERATIONS
                  ? await this.mutations.preview(this.sourceOperations(edits, requestId))
                  : { success: false, error: `PREVIEW_LIMIT: Review 1–${MAX_STAGED_OPERATIONS} edits at a time.` };
                ws.send(JSON.stringify({ type: 'source-preview', requestId, ...result }));
                return;
              }

              if (message.type === 'get-tree') {
                const requestedFile = message.file;
                let file: string | null = null;
                try { file = this.projectPaths.sourceFile(requestedFile || findProjectEntryFile(this.projectPaths.root)!); } catch {}
                if (file) {
                  const code = fs.readFileSync(file, 'utf-8');
                  const tree = buildComponentTree(code, file);
                  const normPath = normalizePathKey(file);
                  ws.send(JSON.stringify({
                    type: 'tree',
                    file,
                    requestedFile,
                    tree,
                    workspaceObjects: /\.[jt]sx?$/.test(file) ? this.mutations.workspaceObjects(code, file) : [],
                    digest: contentDigest(code),
                    generation: this.fileGenerations.get(normPath) || 0
                  }));
                } else {
                  ws.send(JSON.stringify({
                    type: 'tree',
                    file: requestedFile || null,
                    tree: null,
                    error: `Invalid or unaccessible file: ${requestedFile}`
                  }));
                }
                return;
              }

              if (message.type === 'inspect-style-sources') {
                const { requestId, file, line, column, expectedDigest } = message;
                if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) return;
                try {
                  const sources = this.mutations.inspectStyleSources(file, { line, column, expectedDigest }, message.owners);
                  ws.send(JSON.stringify({ type: 'style-sources', requestId, success: true, sources }));
                } catch (error) {
                  ws.send(JSON.stringify({ type: 'style-sources', requestId, success: false,
                    error: error instanceof Error ? error.message : String(error) }));
                }
                return;
              }

              if (['inspect-css-rule', 'inspect-inline-styles', 'inspect-stylesheet'].includes(message.type)) {
                const { requestId } = message;
                if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) return;
                try {
                  const styles = message.type === 'inspect-css-rule'
                    ? this.mutations.inspectCssRule(message.file, { selector: message.selector, media: message.media })
                    : message.type === 'inspect-stylesheet' ? this.mutations.inspectStylesheet(message.file)
                    : this.mutations.inspectInlineStyles(message.file, {
                      line: message.line, column: message.column, expectedDigest: message.expectedDigest,
                    });
                  ws.send(JSON.stringify({ type: 'inspector-style-source', requestId, styles }));
                } catch (error) {
                  ws.send(JSON.stringify({ type: 'inspector-style-source', requestId, error: error instanceof Error ? error.message : String(error) }));
                }
                return;
              }

              if (['undo', 'UNDO', 'redo', 'REDO', 'JUMP_TO_HISTORY'].includes(message.type)) {
                const action = message.type === 'JUMP_TO_HISTORY' ? message.index : message.type.toLowerCase();
                const transactionId = message.transactionId || randomUUID();
                try {
                  const result = await this.mutations.restoreHistory(
                    transactionId, this.history, action
                  );
                  if (result.success) {
                    for (const file of result.changedFiles) this.recordSelfWrite(file.path);
                    ws.send(JSON.stringify({ type: 'HISTORY_UPDATE', ...this.history.getState() }));
                  }
                  ws.send(JSON.stringify({ type: 'status', action, ...result }));
                } catch (err: any) {
                  ws.send(JSON.stringify({ type: 'status', action, transactionId, success: false, error: err.message }));
                }
                return;
              }

              if (message.type === 'GET_HISTORY') {
                ws.send(JSON.stringify({
                  type: 'HISTORY_UPDATE',
                  ...this.history.getState()
                }));
                return;
              }

              ws.send(JSON.stringify({
                type: 'status',
                success: false,
                error: `Unsupported message type: ${message.type}`,
              }));
            } catch (err: any) {
              console.error('[Glide] WebSocket handler error:', err);
              ws.send(
                JSON.stringify({
                  type: 'status',
                  success: false,
                  // Only a parse failure is malformed JSON; other failures keep their own reason.
                  error: err instanceof SyntaxError ? `Malformed JSON: ${err.message}` : String(err?.message ?? err),
                })
              );
            }
          });
        });

        this.wss.on('error', (err) => {
          reject(err);
        });

        if (this.hosted) {
          resolve();
          return;
        }
        this.server!.on('error', (err) => {
          console.error('[Glide HTTP] Server error:', err);
          // A listen failure such as EADDRINUSE; the WebSocket server no longer relays it.
          reject(err);
        });

        this.server!.listen(this.port, this.config.remoteAccess?.bindAddress ?? '127.0.0.1', () => {
          resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  public async stop(): Promise<void> {
    // An attached dev server belongs to its owner; only stop listening for Glide's socket on it.
    if (this.hosted?.onUpgrade) this.hosted.httpServer.off('upgrade', this.hosted.onUpgrade);
    if (this.stopRegistry) {
      try { await this.stopRegistry(); } catch (err) { console.error('[Glide] Error closing registry watcher:', err); }
      this.stopRegistry = null;
    }
    if (this.watcher) {
      try {
        await this.watcher.close();
      } catch (err) {
        console.error('[Glide Watcher] Error closing watcher:', err);
      }
      this.watcher = null;
    }
    // Proxied dev server sockets would keep the HTTP server from closing.
    for (const socket of this.proxiedSockets) socket.destroy();
    this.proxiedSockets.clear();
    return new Promise((resolve, reject) => {
      if (this.wss) {
        if (this.wss.clients) {
          for (const client of this.wss.clients) {
            try {
              client.terminate();
            } catch {}
          }
        }
        this.wss.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          this.wss = null;
          this.closeHttpServer(resolve, reject);
        });
      } else {
        this.closeHttpServer(resolve, reject);
      }
    });
  }

  private closeHttpServer(resolve: () => void, reject: (err: Error) => void) {
    if (this.server) {
      this.server.close((err) => {
        if (err) {
          reject(err);
        } else {
          this.server = null;
          resolve();
        }
      });
    } else {
      resolve();
    }
  }


  private async handleSourceMutation(ws: WebSocket, message: any): Promise<void> {
    const transactionId = message.batchId || message.transactionId;
    let edits: any[];
    if (message.type === 'batch-edit') {
      if (!Array.isArray(message.edits) || !message.edits.length) {
        ws.send(JSON.stringify({ type: 'status', action: message.type, transactionId, success: false, error: 'Empty or invalid batch-edit payload' }));
        return;
      }
      edits = message.edits;
    } else if (message.type === 'edit') {
      edits = [message];
    } else {
      const target = message.type === 'insert' ? message.parentId
        : message.type === 'group' ? message.selectedIds?.[0]
        : message.sourceId || message.targetId || message.groupId;
      const local = typeof target === 'string' && target.match(/^line:(\d+):col:(\d+)(?::([a-fA-F0-9]+))?$/);
      const match = local || (typeof target === 'string' && target.match(/^.*?:(\d+):(\d+)(?::([a-fA-F0-9]+))?$/));
      edits = [{ ...message, line: match ? Number(match[1]) : 0, column: match ? Number(match[2]) + (local ? 1 : 0) : 0,
        hash: match ? match[3] : undefined, change: { ...message, source: target, parentId: message.newParentId || message.parentId, sources: message.selectedIds } }];
    }
    const operations = this.sourceOperations(edits, transactionId);
    const result = await this.mutations.execute(transactionId, operations);
    if (result.success && !this.notifiedTransactions.has(transactionId)) {
      this.notifiedTransactions.add(transactionId);
      if (this.notifiedTransactions.size > 200) this.notifiedTransactions.delete(this.notifiedTransactions.values().next().value!);
      for (const op of operations) for (const callback of this.editCallbacks) {
        // Observers run after persistence and cannot turn a committed result into a failure.
        try { await callback(op.filePath, op.line, op.column, op.change as EditChange, op.hash); }
        catch (error) { console.warn('[Glide] Post-commit observer failed:', error); }
      }
    }
    ws.send(JSON.stringify({ type: 'status', action: message.type, ...result,
      count: result.success ? result.operationResults.length : 0 }));
    if (result.success) ws.send(JSON.stringify({ type: 'HISTORY_UPDATE', ...this.history.getState() }));
  }

  private sourceOperations(edits: any[], transactionId: string): MutationOperation[] {
    return edits.map((item, index) => ({
      operationId: item?.operationId || `${transactionId}:${index}`, filePath: item?.file,
      expectedDigest: item?.expectedDigest, line: item?.line, column: item?.column,
      hash: item?.hash, breakpoint: item?.breakpoint, pseudoState: item?.pseudoState,
      authoringRepresentation: item?.authoringRepresentation,
      change: { ...item?.change, breakpoint: item?.breakpoint ?? item?.change?.breakpoint,
        pseudoState: item?.pseudoState ?? item?.change?.pseudoState,
        authoringRepresentation: item?.authoringRepresentation ?? item?.change?.authoringRepresentation },
    }));
  }

  /** Observe persisted edits. Callbacks must not perform source writes. */
  public onEdit(callback: EditCallback): void {
    this.editCallbacks.push(callback);
  }
}
