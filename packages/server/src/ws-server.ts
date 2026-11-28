import { getRequestListener } from '@hono/node-server';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer, Server, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from 'http';
import type { Duplex } from 'stream';
import * as fs from 'fs';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { getEditorHTML, getReactEditorHTML } from '@srivarsank/overlay';
import { buildComponentTree, GlideConfig, DEFAULT_CONFIG, resolveComponentDefinition, trustedWindowMessage, createFrameQueries, createElementInstances, loadTailwindTheme, editorShortcut, isPreviewAutoLayoutWrapper, previewSizing, createPreviewOverrides, createWorkbenchDrag, canvasLandings, canvasAbsoluteBasis, inspectorRules, getAnnotationPoint, installCanvasGestureForwarding, canvasNavigationKey, MAX_STAGED_OPERATIONS } from '@srivarsank/core';
import * as path from 'path';
import chokidar from 'chokidar';
import { parseJSXElements, inspectJSXProps, listWorkspaceObjects, forwardsClassName, activeVariants } from '@srivarsank/ast-writer';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createAnnotationRoutes } from './annotation-routes.js';
import { AnnotationStore } from './annotation-store.js';
import { HistoryStore } from './history-manager.js';
import { MutationService, contentDigest, type MutationOperation } from './mutation-service.js';
import { ProjectPaths } from './project-paths.js';
import { trustedRequest, validateMessage } from './session-security.js';
import { finalizeEditorChanges } from './editor-git.js';
import { getEditorAsset } from './editor-assets.js';
import { maintainRegistryFile } from './registry-file.js';
import type { EditCallback, EditChange } from '@srivarsank/core';

const execFileAsync = promisify(execFile);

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

// ── Glide Bridge Script (injected into proxied HTML) ──────────────────────
// Self-contained IIFE with full CST detection. Injected into user's app HTML
// by the proxy route so no Vite plugin install is required.
export function buildGlideBridgeInlineScript(cfg: GlideConfig): string {
  const sourceAttr = cfg.sourceAttribute || 'data-gl-source';
  const hoverAttr  = cfg.hoverAttribute  || 'data-glide-hover';
  const selectedAttr = cfg.selectedAttribute || 'data-glide-selected';
  // Inline the bridge via the vite-plugin's buildBridgeScript equivalent,
  // but using plain string template to avoid any import dependency.
  return `<script data-glide-bridge="1">
(function() {
  if (window === window.top) return;
  if (window.__glide_initialized__) return;
  window.__glide_initialized__ = true;
  var elementInstances = (${createElementInstances.toString()})();
  var previewOverrides = (${createPreviewOverrides.toString()})();
  var workbenchDrag = (${createWorkbenchDrag.toString()})(window);

  // Inject highlight styles
  var style = document.createElement('style');
  style.id = '__glide_styles__';
  style.textContent = [
    'html:not([data-glide-workbench-overlay]) [${hoverAttr}]{outline:2px solid rgba(56,189,248,0.6)!important;outline-offset:1px;}',
    'html:not([data-glide-workbench-overlay]) [${selectedAttr}]{outline:2px solid #38bdf8!important;outline-offset:2px;}',
    'html[data-glide-workbench-overlay]:not([data-glide-workbench-dragging]) [${hoverAttr}]:not([${selectedAttr}]){outline:1px solid #5187eb!important;outline-offset:0!important;}',
    'html[data-glide-workbench-overlay="multiple"] [${selectedAttr}]{outline:1px solid #3478ed!important;outline-offset:0!important;}',
    'html[data-glide-design-mode] *, html[data-glide-design-mode] *::before, html[data-glide-design-mode] *::after { animation: none !important; transition: none !important; caret-color: transparent; }',
    'html[data-glide-design-mode] [contenteditable]:not([contenteditable="false"]) { caret-color: auto; }',
    'html[data-glide-design-mode] :is([data-glide-workbench-draggable], [data-glide-workbench-draggable] *):not([contenteditable], [contenteditable] *){cursor:grab!important;} html[data-glide-design-mode] [data-glide-workbench-draggable]{touch-action:none;} html[data-glide-workbench-dragging] :is([data-glide-workbench-draggable], [data-glide-workbench-draggable] *){cursor:grabbing!important;}'
  ].join(' ');
  document.head.appendChild(style);
  var interactionMode = false;
  var editorShortcuts = false;
  if (document.documentElement) document.documentElement.setAttribute('data-glide-design-mode', '');

  // ── CST: CSS Selector Tree ──────────────────────────────────────────────
  function getCSSPath(el) {
    if (!el || el === document.documentElement) return 'html';
    if (el === document.body) return 'body';
    if (el.id && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(el.id)) return '#' + el.id;
    var tag = el.tagName.toLowerCase();
    var parent = el.parentNode;
    if (!parent) return tag;
    var classes = [];
    for (var i = 0; i < el.classList.length; i++) {
      var c = el.classList[i];
      if (c.indexOf('__glide') === 0) continue;
      try { classes.push('.' + CSS.escape(c)); } catch(e) { classes.push('.' + c); }
    }
    var classSel = tag + classes.join('');
    try {
      if (classes.length > 0 && parent.querySelectorAll(classSel).length === 1)
        return getCSSPath(parent) + ' > ' + classSel;
    } catch(e) {}
    var siblings = parent.children;
    var idx = 1;
    for (var j = 0; j < siblings.length; j++) {
      if (siblings[j] === el) break;
      if (siblings[j].tagName === el.tagName) idx++;
    }
    return getCSSPath(parent) + ' > ' + tag + ':nth-of-type(' + idx + ')';
  }

  function getElId(el) {
    if (!el) return '';
    var src = el.getAttribute && el.getAttribute('${sourceAttr}');
    return src || ('__glide_cst_' + getCSSPath(el));
  }

  function resolveElementById(id, instanceId) {
    if (instanceId) return elementInstances.find(instanceId);
    if (!id) return null;
    if (selected && selected.isConnected && getElId(selected) === id) return selected;
    var prefix = '__glide_cst_';
    try {
      return id.startsWith(prefix) ? document.querySelector(id.slice(prefix.length))
        : document.querySelector('[${sourceAttr}="' + id.replace(/"/g,'\\"') + '"]');
    } catch(e) { return null; }
  }

  function resolveElementAtPoint(x, y) {
    var direct = document.elementFromPoint(x, y);
    if (!direct || direct === document.body || direct === document.documentElement) return null;
    var src = direct.closest && direct.closest('[${sourceAttr}]');
    if (src) return src;
    var cur = direct;
    while (cur && cur !== document.body) {
      if (cur.nodeType === 1) { var r = cur.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return cur; }
      cur = cur.parentNode;
    }
    return direct;
  }

  function getElementTextContent(el) {
    if (!el || el.nodeType !== 1) return undefined;
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') return el.value;
    if (tag === 'svg' || tag === 'img' || tag === 'canvas' || tag === 'video') return undefined;

    // Direct text node children
    var directText = '';
    el.childNodes.forEach(function(n) {
      if (n.nodeType === 3) directText += n.textContent;
    });
    directText = directText.trim();

    if (!el.children || el.children.length === 0) {
      return (directText || el.textContent || '').trim();
    }

    if (directText.length > 0) {
      return directText;
    }

    var inlineTags = { span:1, b:1, strong:1, em:1, i:1, code:1, a:1, small:1, sub:1, sup:1, mark:1, u:1, s:1, abbr:1, label:1 };
    var isInlineOnly = true;
    for (var i = 0; i < el.children.length; i++) {
      if (!inlineTags[el.children[i].tagName.toLowerCase()]) {
        isInlineOnly = false;
        break;
      }
    }
    if (isInlineOnly) {
      return (el.innerText || el.textContent || '').trim();
    }

    return undefined;
  }

  // \`refresh\` re-reports an element that is already selected (it moved or re-rendered); it is not a click.
  function sendMsgForAny(type, el, isShift, refresh) {
    if (!el) return;
    if (type === 'glide:element-selected') rememberSlot(el);
    var src = getElId(el);
    var instanceId = elementInstances.identify(el);
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var styles = {
      gridTemplateColumns: cs.gridTemplateColumns,
      gridTemplateRows: cs.gridTemplateRows,
      gridAutoFlow: cs.gridAutoFlow,
      minWidth: cs.minWidth,
      maxWidth: cs.maxWidth,
      minHeight: cs.minHeight,
      maxHeight: cs.maxHeight,
      overflow: cs.overflow,
      borderStyle: cs.borderStyle,
      borderTopLeftRadius: cs.borderTopLeftRadius,
      borderTopRightRadius: cs.borderTopRightRadius,
      borderBottomRightRadius: cs.borderBottomRightRadius,
      borderBottomLeftRadius: cs.borderBottomLeftRadius,
      fontStyle: cs.fontStyle,
      textDecorationLine: cs.textDecorationLine,
      right: cs.right,
      bottom: cs.bottom,
      tagName: el.tagName.toLowerCase(), display: cs.display,
      flexDirection: cs.flexDirection, justifyContent: cs.justifyContent,
      alignItems: cs.alignItems, flexWrap: cs.flexWrap, gap: cs.gap, rowGap: cs.rowGap, columnGap: cs.columnGap,
      marginTop: cs.marginTop, marginBottom: cs.marginBottom,
      marginLeft: cs.marginLeft, marginRight: cs.marginRight,
      paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom,
      paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight,
      fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, translate: cs.translate,
      lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing,
      textAlign: cs.textAlign, color: cs.color,
      backgroundColor: cs.backgroundColor, background: cs.background,
      backgroundImage: cs.backgroundImage, opacity: cs.opacity,
      borderColor: cs.borderColor, borderWidth: cs.borderWidth,
      borderRadius: cs.borderRadius, boxShadow: cs.boxShadow,
      transform: cs.transform, width: cs.width, height: cs.height,
      position: cs.position, top: cs.top, left: cs.left,
      flex: cs.flex, flexGrow: cs.flexGrow, alignSelf: cs.alignSelf,
      inlineStyle: (el.getAttribute && el.getAttribute('style')) || ''
    };
    window.parent.postMessage({ type: type, source: src, instanceId: instanceId,
      tagName: el.tagName.toLowerCase(), classNames: el.className, isShift: !!isShift, refresh: !!refresh,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height } }, '*');
    window.parent.postMessage({ type: 'glide:overlay', source: src, instanceId: instanceId, isShift: !!isShift, refresh: !!refresh,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      isHover: type === 'glide:element-hovered', computedStyles: styles,
      sizing: type === 'glide:element-selected' ? (${previewSizing.toString()})(el, cs) : null,
      textEditable: el instanceof HTMLElement && !el.children.length
        && !/^(input|textarea|select|script|style)$/.test(el.localName)
        && Array.prototype.some.call(el.childNodes, function(node) { return node.nodeType === 3; }),
      textContent: getElementTextContent(el)
    }, '*');
  }

  var hovered = null, selected = null;
  var hoveredFromLayer = false;

  function clearSelectionMarkers() {
    var marked = document.querySelectorAll('[${selectedAttr}]');
    for (var i = 0; i < marked.length; i++) marked[i].removeAttribute('${selectedAttr}');
  }

  function selectElement(target, isShift) {
    if (isShift && target.hasAttribute('${selectedAttr}')) {
      target.removeAttribute('${selectedAttr}');
      if (selected === target) selected = document.querySelector('[${selectedAttr}]');
      window.parent.postMessage({ type: 'glide:element-deselected', source: getElId(target), instanceId: elementInstances.identify(target) }, '*');
      if (selected) sendMsgForAny('glide:element-selected', selected, false, true);
      return;
    }
    if (!isShift) clearSelectionMarkers();
    selected = target;
    target.setAttribute('${selectedAttr}', '');
    sendMsgForAny('glide:element-selected', target, isShift);
  }

  // Where the selection sits among the stamped elements: a remount after a save can move every stamp.
  var selectedSlot = null;
  function rememberSlot(el) {
    var stamped = document.querySelectorAll('[${sourceAttr}]');
    selectedSlot = { index: Array.prototype.indexOf.call(stamped, el), count: stamped.length };
  }

  // ── DOM tree serializer ─────────────────────────────────────────────────
  // Builds a lightweight node tree from live DOM for the Layers panel.
  // Skips script/style/noscript/template and Glide-injected nodes.
  var SKIP_TAGS = { SCRIPT:1, STYLE:1, NOSCRIPT:1, TEMPLATE:1, META:1, LINK:1, TITLE:1 };
  var MAX_DEPTH = 12;
  function serializeDOMNode(el, depth) {
    if (!el || el.nodeType !== 1) return null;
    if (SKIP_TAGS[el.tagName]) return null;
    if (el.hasAttribute('data-glide-bridge')) return null;
    if (el.id === '__glide_styles__') return null;
    var id = getElId(el);
    var tag = el.tagName.toLowerCase();
    var cls = (typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '')).trim();
    // Gather direct text content
    var text = '';
    el.childNodes.forEach(function(n) { if (n.nodeType === 3) text += n.textContent; });
    text = text.trim().replace(/\\s+/g, ' ');
    if (!text && (!el.children || el.children.length === 0)) {
      text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
    }
    if (text) text = text.slice(0, 60);

    var alt = '';
    var src = '';
    var imageLabel = '';
    if (tag === 'img') {
      alt = el.getAttribute('alt') || '';
      src = el.getAttribute('src') || '';
      var imgName = '';
      if (src) {
        try {
          var cleanSrc = src.split('?')[0].split('#')[0];
          var lastSlash = Math.max(cleanSrc.lastIndexOf('/'), cleanSrc.lastIndexOf(String.fromCharCode(92)));
          imgName = (lastSlash >= 0) ? cleanSrc.substring(lastSlash + 1) : cleanSrc;
        } catch(e) {}
      }
      imageLabel = alt || imgName || 'Image';
    }

    var children = [];
    if (depth < MAX_DEPTH && el.children) {
      for (var i = 0; i < el.children.length; i++) {
        var child = serializeDOMNode(el.children[i], depth + 1);
        if (child) children.push(child);
      }
    }
    return {
      id: id,
      instanceId: elementInstances.list(el),
      name: tag,
      className: cls,
      text: text || undefined,
      alt: alt || undefined,
      src: src || undefined,
      imageLabel: imageLabel || undefined,
      autoLayout: (${isPreviewAutoLayoutWrapper.toString()})(el, '${sourceAttr}', '${hoverAttr}', '${selectedAttr}') || undefined,
      children: children
    };
  }

  // ── SceneGraph serializer (includes live bounding rects) ─────────────────
  // Sends glide:scene-nodes — consumed by the overlay SceneGraph for hit-test.
  function serializeSceneNode(el, depth) {
    if (!el || el.nodeType !== 1) return null;
    if (SKIP_TAGS[el.tagName]) return null;
    if (el.hasAttribute('data-glide-bridge')) return null;
    if (el.id === '__glide_styles__') return null;
    var id = getElId(el);
    var tag = el.tagName.toLowerCase();
    var r = el.getBoundingClientRect();
    var sceneRect = {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height)
    };
    // Skip zero-size elements (invisible/display:none)
    if (sceneRect.width === 0 && sceneRect.height === 0) return null;
    var children = [];
    if (depth < MAX_DEPTH && el.children) {
      for (var i = 0; i < el.children.length; i++) {
        var child = serializeSceneNode(el.children[i], depth + 1);
        if (child) children.push(child);
      }
    }
    return { id: id, tag: tag, rect: sceneRect, children: children };
  }

  // \`rendered\`: the page was just rendered from source (loaded, or elements or stamps changed), so its stamps are current.
  var lastAnnotationViewport = '';
  function sendAnnotationViewport(force) {
    if (!window.location) return;
    var position = [window.location.pathname, window.scrollX, window.scrollY];
    var signature = JSON.stringify(position);
    if (!force && signature === lastAnnotationViewport) return;
    lastAnnotationViewport = signature;
    window.parent.postMessage({ type: 'glide:annotation-viewport', path: position[0], x: position[1], y: position[2] }, '*');
  }
  window.addEventListener('scroll', function() { sendAnnotationViewport(false); }, { passive: true });
  window.addEventListener('popstate', function() { sendAnnotationViewport(true); });

  function sendDOMTree(rendered) {
    var body = document.body;
    if (!body) return;
    elementInstances.reset();
    var tree = [];
    for (var i = 0; i < body.children.length; i++) {
      var node = serializeDOMNode(body.children[i], 0);
      if (node) tree.push(node);
    }
    window.parent.postMessage({ type: 'glide:dom-tree', tree: tree, rendered: !!rendered }, '*');
    sendAnnotationViewport(false);
    // Also send scene nodes (with rects) for the spatial hit-test SceneGraph
    var sceneNodes = [];
    for (var j = 0; j < body.children.length; j++) {
      var sn = serializeSceneNode(body.children[j], 0);
      if (sn) sceneNodes.push(sn);
    }
    window.parent.postMessage({ type: 'glide:scene-nodes', nodes: sceneNodes }, '*');
  }

  // Send ready + tree once DOM is available
  function initBridge() {
    window.parent.postMessage({ type: 'glide:ready', source: '__glide_cst_body', title: document.title }, '*');
    sendDOMTree(true);
    // Re-send tree on dynamic mutations (throttled)
    if (window.MutationObserver) {
      var mutTimer = null;
      // Stamped elements were added or removed, or stamps moved: the source was re-rendered. A class change may be the
      // editor's preview, and a <style> swap is Tailwind's CSS update; neither means the stamps are current.
      var mutRendered = false;
      var stamped = function(node) {
        return node.nodeType === 1 && (node.hasAttribute('${sourceAttr}') || !!node.querySelector('[${sourceAttr}]'));
      };
      var rendersSource = function(record) {
        if (record.type === 'attributes') return record.attributeName === '${sourceAttr}';
        return record.type === 'childList' && (Array.prototype.some.call(record.addedNodes || [], stamped)
          || Array.prototype.some.call(record.removedNodes || [], stamped));
      };
      var obs = new MutationObserver(function(records) {
        var changed = records.some(function(record) {
          if (record.type === 'attributes' && (record.attributeName === '${hoverAttr}' || record.attributeName === '${selectedAttr}' || record.attributeName === 'data-glide-design-mode')) return false;
          var target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
          return !target || ((target.id || '').indexOf('__glide_') !== 0 && !(target.closest && target.closest('[data-glide-bridge]')));
        });
        if (records.some(rendersSource)) mutRendered = true;
        if (!changed || mutTimer !== null) return;
        mutTimer = setTimeout(function() {
          mutTimer = null;
          // The tree goes first: it tells the editor the page re-rendered, so the stamps that follow are current.
          sendDOMTree(mutRendered);
          mutRendered = false;
          if (selected && selected.isConnected === false) {
            var source = selected.getAttribute('${sourceAttr}');
            var candidates = document.querySelectorAll('[${sourceAttr}]');
            // A remount after a save can move every stamp; with the same stamped elements, the selection is the one in its place.
            selected = selectedSlot && selectedSlot.index >= 0 && selectedSlot.count === candidates.length ? candidates[selectedSlot.index] : null;
            for (var i = 0; !selected && source && i < candidates.length; i++) {
              if (candidates[i].getAttribute('${sourceAttr}') === source) { selected = candidates[i]; break; }
            }
            if (selected && !interactionMode) selected.setAttribute('${selectedAttr}', '');
            else window.parent.postMessage({ type: 'glide:clear-selection' }, '*');
          }
          if (hovered && hovered.isConnected === false) {
            hovered = null;
            window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
          }
          if (selected && !interactionMode) sendMsgForAny('glide:element-selected', selected, false, true);
        }, 50);
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBridge);
  } else {
    initBridge();
  }

  function getEditorUrl() {
    return (window.location.ancestorOrigins && window.location.ancestorOrigins[0]) || document.referrer;
  }

  (${installCanvasGestureForwarding.toString()})(window, {
    enabled: function() { return editorShortcuts && !interactionMode; },
    editorUrl: getEditorUrl,
    selectedAttribute: ${JSON.stringify(selectedAttr)},
    navigationKey: (${canvasNavigationKey.toString()}),
    trustedMessage: (${trustedWindowMessage.toString()}),
  });

  window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && workbenchDrag.cancel()) {
      e.preventDefault();
      return;
    }
    var action = editorShortcuts && !interactionMode && (${editorShortcut.toString()})(e);
    if (!action) return;
    e.preventDefault();
    window.parent.postMessage({ type: 'glide:editor-shortcut', action: action }, '*');
  });
  // Parent can also request a fresh tree at any time (e.g. after iframe reload)
  window.addEventListener('message', function(e) {
    if (!(${trustedWindowMessage.toString()})(e, window.parent, getEditorUrl())) return;
    if (!e.data || !e.data.type) return;
    if (e.data.type === 'glide:enable-editor-shortcuts') editorShortcuts = true;
    // Same frame queries as the Vite bridge (insert tools ask for the container under a point).
    if (e.data.type === 'glide:query') {
      var answer = null;
      try {
        answer = (${createFrameQueries.toString()})(window, { source: ${JSON.stringify(sourceAttr)}, selected: ${JSON.stringify(selectedAttr)}, hover: ${JSON.stringify(hoverAttr)} })(e.data.query, e.data.payload);
      } catch (_) {}
      window.parent.postMessage({ type: 'glide:query-result', id: e.data.id, result: answer }, '*');
      return;
    }
    if (e.data.type === 'glide:workbench-select-point') {
      if (!interactionMode && Number.isFinite(e.data.x) && Number.isFinite(e.data.y)) {
        var hit = resolveElementAtPoint(e.data.x, e.data.y);
        if (hit) selectElement(hit, !!e.data.isShift);
      }
      return;
    }
    if (e.data.type === 'glide:refresh-inspector-selection') {
      var refreshed = elementInstances.find(e.data.instanceId);
      if (refreshed?.hasAttribute('${selectedAttr}')) sendMsgForAny('glide:element-selected', refreshed, false, true);
      return;
    }
    if (e.data.type === 'glide:annotation-scroll') {
      if (Number.isFinite(e.data.x) && Number.isFinite(e.data.y)) {
        window.scrollTo(e.data.x - window.innerWidth / 2, e.data.y - window.innerHeight / 2);
      }
      return;
    }
    if (e.data.type === 'glide:annotation-point') {
      var target = e.data.instanceId && elementInstances.find(e.data.instanceId);
      var point = (${getAnnotationPoint.toString()})(window, '${sourceAttr}', e.data.point, target);
      window.parent.postMessage({ type: 'glide:annotation-point-result', requestId: e.data.requestId, point }, e.origin);
      return;
    }
    if (e.data.type === 'glide:inspector-rules') {
      var inspected = elementInstances.find(e.data.instanceId);
      window.parent.postMessage({ type: 'glide:inspector-rules-result', requestId: e.data.requestId,
        rules: inspected ? (${inspectorRules.toString()})(window, inspected) : [] }, e.origin);
      return;
    }
    if (e.data.type === 'glide:workbench-landings') {
      var moving = e.data.instanceId && elementInstances.find(e.data.instanceId);
      var candidates = moving && !interactionMode
        ? (${canvasLandings.toString()})(window, moving, e.data.x, e.data.y, '${sourceAttr}', elementInstances.identify)
        : [];
      var absolute = moving && !interactionMode && e.data.measureAbsolute ? (${canvasAbsoluteBasis.toString()})(window, moving) : undefined;
      window.parent.postMessage({ type: 'glide:workbench-landings-result', requestId: e.data.requestId, candidates, absolute }, e.origin);
      return;
    }
    if (e.data.type === 'glide:workbench-drag-target') {
      workbenchDrag.setTarget(e.data.instanceId ? elementInstances.find(e.data.instanceId) : null, e.data.instanceId, e.data.scale);
      return;
    }
    if (e.data.type === 'glide:workbench-drag-cancel') {
      workbenchDrag.cancel(e.data.pointerId);
      return;
    }
    if (e.data.type === 'glide:workbench-overlay') {
      document.documentElement.setAttribute('data-glide-workbench-overlay', e.data.multiple ? 'multiple' : 'single');
    }
    if (e.data.type === 'glide:set-interaction-mode') {
      interactionMode = !!e.data.enabled;
      if (interactionMode) workbenchDrag.setTarget(null, '', 0);
      if (document.documentElement) {
        if (interactionMode) document.documentElement.removeAttribute('data-glide-design-mode');
        else document.documentElement.setAttribute('data-glide-design-mode', '');
      }
      if (interactionMode) {
        if (hovered) hovered.removeAttribute('${hoverAttr}');
        hovered = null;
        var marked = document.querySelectorAll('[${selectedAttr}]');
        for (var m = 0; m < marked.length; m++) marked[m].removeAttribute('${selectedAttr}');
      } else if (selected && selected.isConnected !== false) {
        selected.setAttribute('${selectedAttr}', '');
        sendMsgForAny('glide:element-selected', selected, false, true);
      }
      return;
    }
    if (e.data.type === 'glide:request-dom-tree') { sendDOMTree(); }
    if (e.data.type === 'glide:request-scene-nodes') { sendDOMTree(); }
    if (e.data.type === 'glide:clear-selection') {
      selected = null;
      clearSelectionMarkers();
      return;
    }
    if (e.data.type === 'glide:select-element-by-id') {
      var target = resolveElementById(e.data.id, e.data.instanceId);
      if (target) {
        if (e.data.scrollIntoView) target.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
        selectElement(target, !!e.data.isShift);
      }
    }
    if (e.data.type === 'glide:hover-element-by-id') {
      var htarget = resolveElementById(e.data.id, e.data.instanceId);
      if (htarget) {
        if (hovered && hovered !== htarget) hovered.removeAttribute('${hoverAttr}');
        hovered = htarget;
        hoveredFromLayer = true;
        htarget.setAttribute('${hoverAttr}', '');
        sendMsgForAny('glide:element-hovered', htarget);
      }
    }
    if (e.data.type === 'glide:hover-element-exit') {
      // Leaving a layer row can be delivered after the canvas has reported a new hover.
      if (!hoveredFromLayer) return;
      hoveredFromLayer = false;
      if (hovered) { hovered.removeAttribute('${hoverAttr}'); hovered = null; }
      window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
    if (e.data.type === 'glide:refresh-rects' || e.data.type === 'glide:refresh-selection') {
      if (selected) sendMsgForAny('glide:element-selected', selected, false, true);
      if (hovered) sendMsgForAny('glide:element-hovered', hovered);
    }
    if (e.data.type === 'glide:optimistic-text') {
      var textTarget = resolveElementById(e.data.source || e.data.id, e.data.instanceId);
      if (textTarget && typeof e.data.value === 'string') {
        if (e.data.channel === 'staged') previewOverrides.previewText(textTarget, e.data.value, e.data.previousValue);
        else previewOverrides.writeText(textTarget, e.data.value);
      }
    }
    if (e.data.type === 'glide:clear-text-preview') previewOverrides.clearText(e.data.keep);
    if (e.data.type === 'glide:preview-style' || e.data.type === 'glide:clear-preview') {
      var previewSource = e.data.sourceId || e.data.id;
      var previewTarget = resolveElementById(previewSource, e.data.instanceId);
      if (e.data.type === 'glide:preview-style') {
        if (previewTarget && e.data.styles) previewOverrides.applyStyle(previewTarget, e.data.styles, e.data.channel);
      } else if (previewTarget) {
        previewOverrides.clearStyle(previewTarget, e.data.channel, e.data.keep);
      } else if (!previewSource && !e.data.instanceId) {
        document.querySelectorAll('[style]').forEach(function(el) {
          previewOverrides.clearStyle(el, e.data.channel, e.data.keep);
        });
      }
      return;
    }
  });

  function updateRectsOnScrollOrResize() {
    if (selected) sendMsgForAny('glide:element-selected', selected, false, true);
    if (hovered) sendMsgForAny('glide:element-hovered', hovered);
  }
  window.addEventListener('scroll', updateRectsOnScrollOrResize, { passive: true, capture: true });
  window.addEventListener('resize', updateRectsOnScrollOrResize, { passive: true });

  document.addEventListener('pointermove', function(e) {
    if (interactionMode) return;
    if (workbenchDrag.move(e)) return;
    var el = resolveElementAtPoint(e.clientX, e.clientY);
    if (el) {
      if (hovered !== el || hoveredFromLayer) {
        if (hovered) hovered.removeAttribute('${hoverAttr}');
        hovered = el;
        hoveredFromLayer = false;
        el.setAttribute('${hoverAttr}', '');
        sendMsgForAny('glide:element-hovered', el);
      }
    } else if (hovered) {
      hovered.removeAttribute('${hoverAttr}');
      hovered = null;
      hoveredFromLayer = false;
      window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
  }, true);

  document.addEventListener('pointerdown', function(e) {
    if (interactionMode) return;
    workbenchDrag.clearClick();
    if (e.target.isContentEditable || (e.target.closest && e.target.closest('[contenteditable="true"]'))) return;
    var target = resolveElementAtPoint(e.clientX, e.clientY);
    if (!target) return;
    if (!workbenchDrag.begin(e, target, function() { selectElement(target, false); })) {
      selectElement(target, !!e.shiftKey);
    }
    e.preventDefault();
    e.stopPropagation();
  }, true);

  document.addEventListener('pointerup', function(e) { workbenchDrag.end(e); }, true);
  document.addEventListener('pointercancel', function(e) { workbenchDrag.cancel(e.pointerId); }, true);
  document.addEventListener('lostpointercapture', function(e) { workbenchDrag.cancel(e.pointerId); }, true);

  document.addEventListener('dblclick', function(e) {
    if (interactionMode || e.target.isContentEditable) return;
    var leaf = resolveElementAtPoint(e.clientX, e.clientY);
    if (!(leaf instanceof HTMLElement) || leaf.children.length > 0) return;
    var originalText = leaf.textContent || '';
    if (!originalText.trim()) return;
    var originalContentEditable = leaf.getAttribute('contenteditable');
    // Edit only leaf text without flattening nested authored markup.
    leaf.contentEditable = 'plaintext-only';
    leaf.focus();
    try {
      var range = document.createRange();
      range.selectNodeContents(leaf);
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
    } catch(err) {}

    function onBlur() {
      if (originalContentEditable === null) leaf.removeAttribute('contenteditable');
      else leaf.setAttribute('contenteditable', originalContentEditable);
      var text = leaf.textContent ? leaf.textContent.trim() : '';
      var src = getElId(leaf);
      if (text !== originalText.trim()) {
        // The edit is trimmed, but an edge space that separates the text from adjacent page text is a word break.
        var before = leaf.previousSibling, after = leaf.nextSibling;
        if (text && originalText.charAt(0) === ' ' && before && before.nodeType === 3 && (before.nodeValue || '').slice(-1).trim()) text = ' ' + text;
        if (text && originalText.slice(-1) === ' ' && after && after.nodeType === 3 && (after.nodeValue || '').charAt(0).trim()) text += ' ';
        window.parent.postMessage({ type: 'glide:inline-text-edit', source: src, instanceId: elementInstances.identify(leaf), value: text, previousValue: originalText }, '*');
      } else if (text !== originalText) {
        leaf.textContent = originalText;
      }
      leaf.removeEventListener('blur', onBlur);
      leaf.removeEventListener('keydown', onKeyDown);
    }
    function onKeyDown(event) {
      if (event.key === 'Escape') { event.preventDefault(); leaf.textContent = originalText; leaf.blur(); }
      else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); leaf.blur(); }
    }
    leaf.addEventListener('keydown', onKeyDown);
    leaf.addEventListener('blur', onBlur);
  }, true);

  document.addEventListener('click', function(e) {
    if (workbenchDrag.consumeClick(e)) return;
    if (interactionMode) return;
    if (e.target.isContentEditable || (e.target.closest && e.target.closest('[contenteditable="true"]'))) return;
    var el = resolveElementAtPoint(e.clientX, e.clientY);
    if (el && el !== document.body && el !== document.documentElement) {
      e.preventDefault(); e.stopPropagation();
    } else {
      selected = null;
      clearSelectionMarkers();
      window.parent.postMessage({ type: 'glide:clear-selection' }, '*');
    }
  }, true);

  document.addEventListener('contextmenu', function(e) {
    if (interactionMode) return;
    var leaf = resolveElementAtPoint(e.clientX, e.clientY);
    if (leaf && leaf !== document.body && leaf !== document.documentElement) {
      e.preventDefault();
      e.stopPropagation();

      var layerStack = [];
      var curr = leaf;
      while (curr && curr !== document.body && curr !== document.documentElement) {
        if (curr.hasAttribute && curr.hasAttribute('${sourceAttr}')) {
          var src = curr.getAttribute('${sourceAttr}') || '';
          var tagName = (curr.tagName || '').toLowerCase();
          var name = curr.getAttribute('data-gl-name') || tagName;
          layerStack.push({ source: src, tagName: tagName, name: name });
        }
        curr = curr.parentElement;
      }

      window.parent.postMessage({
        type: 'glide:contextmenu',
        source: getElId(leaf),
        clientX: e.clientX,
        clientY: e.clientY,
        layerStack: layerStack
      }, '*');
    }
  }, true);

})();
<\/script>`
    .replace(/\$\{hoverAttr\}/g, hoverAttr)
    .replace(/\$\{selectedAttr\}/g, selectedAttr)
    .replace(/\$\{sourceAttr\}/g, sourceAttr);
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

/**
 * Walk up from a file path to find the nearest directory containing a .git folder.
 * Returns the directory if found, otherwise falls back to process.cwd().
 */
function findGitRoot(startPath: string): string {
  let dir = fs.statSync(startPath).isDirectory() ? startPath : path.dirname(startPath);
  const root = path.parse(dir).root;
  while (dir !== root) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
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
  private annotationRoutes: ReturnType<typeof createAnnotationRoutes> | null = null;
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
        try {
          fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
          this.annotationRoutes = createAnnotationRoutes({
            store: new AnnotationStore(this.projectPaths.root, this.mutations, stateDirectory),
            editorToken: this.sessionToken,
            mcpToken,
            subscriptionsPath: path.join(stateDirectory, '.glide-annotation-subscriptions.json.' + contentDigest(mcpToken).slice(0, 16)),
          });
        } catch {
          console.warn('[Glide] Annotation storage could not be opened.');
        }
        const annotationListener = this.annotationRoutes && getRequestListener(this.annotationRoutes.fetch);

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
            const render = requestUrl.searchParams.get('editor') === 'react' ? getReactEditorHTML : getEditorHTML;
            res.end(render(this.config, this.sessionToken, { hosted: !!this.hosted, previewOrigin,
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
                    workspaceObjects: listWorkspaceObjects(code, filePath),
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
                    workspaceObjects: /\.[jt]sx?$/.test(file) ? listWorkspaceObjects(code, file) : [],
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

              if (message.type === 'inspect-css-rule' || message.type === 'inspect-inline-styles') {
                const { requestId } = message;
                if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) return;
                try {
                  const styles = message.type === 'inspect-css-rule'
                    ? this.mutations.inspectCssRule(message.file, { selector: message.selector, media: message.media })
                    : this.mutations.inspectInlineStyles(message.file, {
                      line: message.line, column: message.column, expectedDigest: message.expectedDigest,
                    });
                  ws.send(JSON.stringify({ type: 'inspector-style-source', requestId, styles }));
                } catch (error) {
                  ws.send(JSON.stringify({ type: 'inspector-style-source', requestId, error: error instanceof Error ? error.message : String(error) }));
                }
                return;
              }

              if (message.type === 'inspect-props') {
                try {
                  const file = this.projectPaths.sourceFile(message.file);
                  if (!/\.[jt]sx?$/.test(file)) throw new Error('UNSUPPORTED_ADAPTER: Property editing currently requires JSX or TSX.');
                  const code = fs.readFileSync(file, 'utf8');
                  if (!message.expectedDigest || contentDigest(code) !== message.expectedDigest) throw new Error('STALE_DIGEST: Reload the source tree and select the authored layer again.');
                  ws.send(JSON.stringify({ type: 'source-props', requestId: message.requestId, file: message.file,
                    line: message.line, column: message.column, digest: contentDigest(code), success: true,
                    ...inspectJSXProps(code, message.line, message.column) }));
                } catch (error: any) {
                  ws.send(JSON.stringify({ type: 'source-props', requestId: message.requestId, success: false, error: error.message }));
                }
                return;
              }

              // levels[0] is the selected element; each later level is where the component around it is used.
              if (message.type === 'inspect-scopes') {
                try {
                  const levels: any[] = Array.isArray(message.levels) ? message.levels.slice(0, 8) : [];
                  if (levels.length < 2 || levels.some(level => typeof level?.file !== 'string'
                    || !Number.isInteger(level.line) || !Number.isInteger(level.column))) {
                    throw new Error('INVALID_MESSAGE: Edit scopes need the element and at least one component usage.');
                  }
                  const codes = new Map<string, string>();
                  const read = (requested: string) => {
                    if (!codes.has(requested)) {
                      const file = this.projectPaths.sourceFile(requested);
                      if (!/\.[jt]sx?$/.test(file)) throw new Error('UNSUPPORTED_ADAPTER: Edit scopes currently require JSX or TSX.');
                      codes.set(requested, fs.readFileSync(file, 'utf8'));
                    }
                    return codes.get(requested)!;
                  };
                  // A usage edit reaches the element only if every level below it passes className on.
                  const forwards = levels.slice(0, -1).map(level => forwardsClassName(read(level.file), level.line, level.column));
                  const props = levels[1].props && typeof levels[1].props === 'object' ? levels[1].props : {};
                  const variants = activeVariants(read(levels[0].file), levels[0].line, levels[0].column, props);
                  levels.forEach(level => read(level.file));
                  ws.send(JSON.stringify({ type: 'edit-scopes', requestId: message.requestId, success: true, forwards, variants,
                    files: [...codes].map(([file, code]) => ({ file, digest: contentDigest(code) })) }));
                } catch (error: any) {
                  ws.send(JSON.stringify({ type: 'edit-scopes', requestId: message.requestId, success: false, error: error.message }));
                }
                return;
              }

              if (message.type === 'resolve_component') {
                let { file, componentName, openInEditor: shouldOpen } = message;
                if (!componentName) {
                  ws.send(JSON.stringify({
                    type: 'resolved_component',
                    success: false,
                    componentName: '',
                    error: 'componentName is required'
                  }));
                  return;
                }
                if (!file) {
                  file = findProjectEntryFile(this.projectPaths.root);
                }
                const targetFile = file && fs.existsSync(file)
                  ? file
                  : (file && fs.existsSync(path.resolve(this.projectPaths.root, file)) ? path.resolve(this.projectPaths.root, file) : null);

                if (targetFile && this.projectPaths.contains(targetFile)) {
                  try {
                    const def = resolveComponentDefinition({
                      filepath: targetFile,
                      componentName,
                      projectRoot: this.projectPaths.root
                    });

                    if (def) {
                      let opened = false;
                      if (shouldOpen) {
                        try {
                          await execFileAsync('code', ['-g', `${def.file}:${def.line}:${def.column}`], { timeout: 3000 });
                          opened = true;
                        } catch {
                          try {
                            await execFileAsync('cursor', ['-g', `${def.file}:${def.line}:${def.column}`], { timeout: 3000 });
                            opened = true;
                          } catch {}
                        }
                      }

                      ws.send(JSON.stringify({
                        type: 'resolved_component',
                        success: true,
                        componentName,
                        file: def.file,
                        line: def.line,
                        column: def.column,
                        isLocal: def.isLocal,
                        exportType: def.exportType,
                        opened
                      }));
                    } else {
                      ws.send(JSON.stringify({
                        type: 'resolved_component',
                        success: false,
                        componentName,
                        error: `Could not resolve definition for component <${componentName}>`
                      }));
                    }
                  } catch (err: any) {
                    ws.send(JSON.stringify({
                      type: 'resolved_component',
                      success: false,
                      componentName,
                      error: err.message
                    }));
                  }
                } else {
                  // Fallback without targetFile: try resolving in default src/App.tsx with this.projectPaths.root
                  try {
                    const candidateEntry = findProjectEntryFile(this.projectPaths.root) || path.join(this.projectPaths.root, 'src', 'App.tsx');
                    const def = resolveComponentDefinition({
                      filepath: candidateEntry,
                      componentName,
                      projectRoot: this.projectPaths.root
                    });
                    if (def) {
                      ws.send(JSON.stringify({
                        type: 'resolved_component',
                        success: true,
                        componentName,
                        file: def.file,
                        line: def.line,
                        column: def.column,
                        isLocal: def.isLocal,
                        exportType: def.exportType,
                        opened: false
                      }));
                      return;
                    }
                  } catch {}

                  ws.send(JSON.stringify({
                    type: 'resolved_component',
                    success: false,
                    componentName,
                    error: `File not found or unsafe: ${file}`
                  }));
                }
                return;
              }

              if (message.type === 'open_component') {
                const { file, line, column } = message;
                const targetFile = file && fs.existsSync(file)
                  ? file
                  : (file && fs.existsSync(path.resolve(this.projectPaths.root, file)) ? path.resolve(this.projectPaths.root, file) : null);

                if (targetFile && this.projectPaths.contains(targetFile)) {
                  let opened = false;
                  try {
                    await execFileAsync('code', ['-g', `${targetFile}:${line || 1}:${column || 1}`], { timeout: 3000 });
                    opened = true;
                  } catch {
                    try {
                      await execFileAsync('cursor', ['-g', `${targetFile}:${line || 1}:${column || 1}`], { timeout: 3000 });
                      opened = true;
                    } catch {}
                  }

                  ws.send(JSON.stringify({
                    type: 'open_component_status',
                    success: true,
                    file: targetFile,
                    line: line || 1,
                    column: column || 1,
                    opened
                  }));
                } else {
                  ws.send(JSON.stringify({
                    type: 'open_component_status',
                    success: false,
                    error: `File not found or unsafe path: ${file}`
                  }));
                }
                return;
              }

              if (message.type === 'git-branch-create') {
                const { branchName, projectDir } = message;
                if (!branchName || typeof branchName !== 'string' || !/^[a-zA-Z0-9_/-]+$/.test(branchName)) {
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: false,
                    error: 'Invalid branch name format',
                    action: 'create'
                  }));
                  return;
                }
                const cwd = (projectDir && this.projectPaths.contains(projectDir))
                  ? findGitRoot(projectDir)
                  : findGitRoot(this.projectPaths.root);
                console.log(`[Glide] Creating and checking out git branch: ${branchName} in ${cwd}`);
                try {
                  await execFileAsync('git', ['checkout', '-b', branchName], { cwd });
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: true,
                    branch: branchName,
                    action: 'create'
                  }));
                } catch (err: any) {
                  console.error(`[Glide] Failed to create git branch ${branchName}:`, err.message);
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: false,
                    error: err.message,
                    action: 'create'
                  }));
                }
                return;
              }

              if (message.type === 'git-branch-finalize') {
                const { commitMessage, projectDir } = message;
                if (!commitMessage || typeof commitMessage !== 'string') {
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: false,
                    error: 'Invalid commit message',
                    action: 'finalize'
                  }));
                  return;
                }
                const cwd = (projectDir && this.projectPaths.contains(projectDir))
                  ? findGitRoot(projectDir)
                  : findGitRoot(this.projectPaths.root);
                console.log(`[Glide] Finalizing git branch with commit: "${commitMessage}" in ${cwd}`);
                try {
                  const state = this.history.getState();
                  finalizeEditorChanges(this.projectPaths.root,
                    state.stack.slice(0, state.currentIndex + 1).flatMap(entry => entry.diffs), commitMessage);
                  this.history.clear();
                  ws.send(JSON.stringify({ type: 'HISTORY_UPDATE', ...this.history.getState() }));
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: true,
                    action: 'finalize'
                  }));
                } catch (err: any) {
                  console.error(`[Glide] Failed to finalize git branch:`, err.message);
                  ws.send(JSON.stringify({
                    type: 'git-status',
                    success: false,
                    error: err.message,
                    action: 'finalize'
                  }));
                }
                return;
              }

              // The address field of the editor names the dev server. Only the port can change:
              // the proxy always connects to this machine.
              if (message.type === 'set-target-port') {
                const port = message.port;
                const valid = !this.hosted && Number.isInteger(port) && port >= 1 && port <= 65535 && port !== this.servedPort();
                if (valid) {
                  this.targetPort = port;
                  this.config = { ...this.config, targetPort: port };
                  console.log(`[Glide] Preview now shows the dev server on port ${port}`);
                }
                ws.send(JSON.stringify({ type: 'target-port', success: valid, port: this.targetPort,
                  ...(valid ? {} : { error: 'INVALID_OPERATION: Give a port from 1 to 65535 that is not the editor port.' }) }));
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
    this.annotationRoutes?.close();
    this.annotationRoutes = null;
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
