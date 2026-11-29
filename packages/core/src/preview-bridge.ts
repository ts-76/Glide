// @ts-nocheck
import { trustedWindowMessage, editorShortcut, previewSizing, isPreviewAutoLayoutWrapper } from './window-messages.js';
import { createFrameQueries } from './frame-queries.js';
import { createElementInstances } from './element-instances.js';
import { createPreviewOverrides } from './staged-edits.js';
import { createWorkbenchDrag } from './workbench-drag.js';
import { canvasLandings, canvasAbsoluteBasis } from './canvas-placement.js';
import { inspectorRules } from './inspector-rules.js';
import { getAnnotationPoint } from './annotation-anchor.js';
import { installCanvasGestureForwarding, canvasNavigationKey } from './canvas-gestures.js';

/**
 * The bridge script for the app page in the editor iframe. The Vite plugin puts it in the page
 * head, and the server proxy injects it into pages it serves; both send the same code.
 * __GLIDE_*_ATTR__ placeholders become the configured attribute names.
 */
export function buildBridgeScript(sourceAttr: string, hoverAttr: string, selectedAttr: string, snapThresholdPx: number): string {
  const call = `(${glideBridge.toString()})(${snapThresholdPx}, ${trustedWindowMessage.toString()}, ${createFrameQueries.toString()}, ${createElementInstances.toString()}, ${editorShortcut.toString()}, ${previewSizing.toString()}, ${isPreviewAutoLayoutWrapper.toString()}, ${createPreviewOverrides.toString()}, ${createWorkbenchDrag.toString()}, ${canvasLandings.toString()}, ${canvasAbsoluteBasis.toString()}, ${inspectorRules.toString()}, ${getAnnotationPoint.toString()}, ${installCanvasGestureForwarding.toString()}, ${canvasNavigationKey.toString()});`;
  // Replacer functions insert the names literally; a replacement string would expand `$&`.
  return '\n' + call
    .replace(/__GLIDE_SOURCE_ATTR__/g, () => sourceAttr)
    .replace(/__GLIDE_HOVER_ATTR__/g, () => hoverAttr)
    .replace(/__GLIDE_SELECTED_ATTR__/g, () => selectedAttr) + '\n';
}

/**
 * Runs in the user's page inside the editor iframe, never in Node. buildBridgeScript sends this
 * function's source text, so the body must not use imports or anything declared outside it.
 * __GLIDE_*_ATTR__ strings are replaced with the configured attribute names.
 */
export function glideBridge(snapThresholdPx, trustedWindowMessage, createFrameQueries, createElementInstances, editorShortcut, previewSizing, isPreviewAutoLayoutWrapper, createPreviewOverrides, createWorkbenchDrag, canvasLandings, canvasAbsoluteBasis, inspectorRules, getAnnotationPoint, installCanvasGestureForwarding, canvasNavigationKey) {
  // ── GUARD: Only activate inside the Glide editor iframe ──────────────
  // When accessed directly in a browser tab (localhost:5173), window === window.top.
  // We bail out immediately so end-users see a normal, uneditable page.
  if (window === window.top) return;

  if (window.__glide_initialized__) return;
  window.__glide_initialized__ = true;
  var elementInstances = createElementInstances();
  var previewOverrides = createPreviewOverrides();
  var workbenchDrag = createWorkbenchDrag(window);

  // Inject highlight styles
  var style = document.createElement('style');
  style.id = '__glide_styles__';
  style.textContent = [
    'html[data-glide-workbench-overlay]:not([data-glide-workbench-dragging]) [__GLIDE_HOVER_ATTR__]:not([__GLIDE_SELECTED_ATTR__]){outline:1px solid #5187eb!important;outline-offset:0!important;}',
    'html[data-glide-workbench-overlay="multiple"] [__GLIDE_SELECTED_ATTR__], html[data-glide-scrolling] [__GLIDE_SELECTED_ATTR__]{outline:1px solid #3478ed!important;outline-offset:0!important;}',
    // Editing must preserve authored layout, typography and gradient paint.
    'html[data-glide-design-mode] *, html[data-glide-design-mode] *::before, html[data-glide-design-mode] *::after { animation: none !important; transition: none !important; caret-color: transparent; }',
    'html[data-glide-design-mode] [contenteditable]:not([contenteditable="false"]) { caret-color: auto; }',
    'html[data-glide-design-mode] :is([data-glide-workbench-draggable], [data-glide-workbench-draggable] *):not([contenteditable], [contenteditable] *){cursor:grab!important;} html[data-glide-design-mode] [data-glide-workbench-draggable]{touch-action:none;} html[data-glide-workbench-dragging] :is([data-glide-workbench-draggable], [data-glide-workbench-draggable] *){cursor:grabbing!important;}'
  ].join(' ');
  document.head.appendChild(style);
  var interactionMode = false;
  var editorShortcuts = false;
  if (document.documentElement) {
    document.documentElement.setAttribute('data-glide-design-mode', '');
    // The editor draws selection chrome over the frame; the page outlines only hover and multiple selection.
    document.documentElement.setAttribute('data-glide-workbench-overlay', 'single');
  }

  var hovered = null;
  var hoveredFromLayer = false;
  var selected = null;
  // Where the selection sits among the stamped elements: a remount after a save can move every stamp.
  var selectedSlot = null;
  function rememberSlot(el) {
    var stamped = document.querySelectorAll('[__GLIDE_SOURCE_ATTR__]');
    selectedSlot = { index: Array.prototype.indexOf.call(stamped, el), count: stamped.length };
  }

  function deselectElement(el) {
    el.removeAttribute('__GLIDE_SELECTED_ATTR__');
    if (selected === el) selected = document.querySelector('[__GLIDE_SELECTED_ATTR__]');
    window.parent.postMessage({ type: 'glide:element-deselected', source: getElId(el), instanceId: elementInstances.identify(el) }, '*');
    if (selected) sendMsg('glide:element-selected', selected, false, true);
  }
  var readyStateSent = false;
  var readyInterval = null;

  // ── CST: CSS Selector Tree element detection (100% fallback) ──────────
  // Generates a unique CSS selector path for ANY DOM element, even those
  // without the Vite-stamped source attribute. Used as a stable identifier
  // so the editor can track, highlight, and inspect any clicked element.
  function getCSSPath(el) {
    if (!el || el === document.documentElement) return 'html';
    if (el === document.body) return 'body';
    // Prefer id — guarantees uniqueness in one step
    if (el.id && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(el.id)) {
      return '#' + el.id;
    }
    var tag = el.tagName.toLowerCase();
    var parent = el.parentNode;
    if (!parent) return tag;
    // Build a class-based selector and test uniqueness within parent
    var classes = [];
    for (var i = 0; i < el.classList.length; i++) {
      var c = el.classList[i];
      // skip glide-internal classes
      if (c.indexOf('__glide') === 0) continue;
      classes.push('.' + CSS.escape(c));
    }
    var classSel = tag + classes.join('');
    // Only use class selector if it matches exactly one sibling
    try {
      if (classes.length > 0 && parent.querySelectorAll(classSel).length === 1) {
        return getCSSPath(parent) + ' > ' + classSel;
      }
    } catch(e) { /* malformed class, fall through */ }
    // Fall back to nth-child index — always unique
    var siblings = parent.children;
    var idx = 1;
    for (var j = 0; j < siblings.length; j++) {
      if (siblings[j] === el) break;
      if (siblings[j].tagName === el.tagName) idx++;
    }
    return getCSSPath(parent) + ' > ' + tag + ':nth-of-type(' + idx + ')';
  }

  // Returns the element's stable identifier: sourceAttr value if present,
  // otherwise a synthetic __glide_cst_<cssPath> key.
  function getElId(el) {
    var src = el.getAttribute && el.getAttribute('__GLIDE_SOURCE_ATTR__');
    if (src) return src;
    return '__glide_cst_' + getCSSPath(el);
  }

  // Resolves the deepest meaningful target element at (x, y).
  // Priority: sourceAttr ancestor → direct elementFromPoint → walk up to first
  // non-glide element with a non-zero bounding rect.
  function resolveElementAtPoint(x, y, preferSrc) {
    var direct = document.elementFromPoint(x, y);
    if (!direct || direct === document.body || direct === document.documentElement) return null;
    // Prefer source-attributed ancestor if any
    if (preferSrc !== false) {
      var src = direct.closest && direct.closest('[__GLIDE_SOURCE_ATTR__]');
      if (src) return src;
    }
    // Walk up until we find an element with a non-trivial bounding rect
    var cur = direct;
    while (cur && cur !== document.body) {
      if (cur.nodeType === 1) {
        var r = cur.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return cur;
      }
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

  // Like sendMsg() but works for ANY element — with or without sourceAttr.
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
    text = text.trim().replace(/\s+/g, ' ');
    if (!text && (!el.children || el.children.length === 0)) {
      text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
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
      autoLayout: isPreviewAutoLayoutWrapper(el, '__GLIDE_SOURCE_ATTR__', '__GLIDE_HOVER_ATTR__', '__GLIDE_SELECTED_ATTR__') || undefined,
      children: children
    };
  }

  // `rendered`: the page was just rendered from source (loaded, or elements or stamps changed), so its stamps are current.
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
  }

  function sendReadyState() {
    if (readyStateSent) return;
    // Try sourceAttr element first; fall back to any visible element in body
    var el = document.querySelector('[__GLIDE_SOURCE_ATTR__]') || (document.body && document.body.firstElementChild);
    if (el) {
      var src = (el.getAttribute && el.getAttribute('__GLIDE_SOURCE_ATTR__')) || getElId(el);
      window.parent.postMessage({ type: 'glide:ready', source: src, title: document.title }, '*');
      sendDOMTree(true);
      readyStateSent = true;
      if (readyInterval) { clearInterval(readyInterval); readyInterval = null; }
    }
  }

  window.__glide_refresh_selection__ = function() {
    if (selected) {
      sendMsg('glide:element-selected', selected, false, true);
    }
  };

  window.__glide_update_selection_node__ = function() {
    var all = document.querySelectorAll('[__GLIDE_SOURCE_ATTR__]');
    if (selected && selected.isConnected === false) {
      var src = selected.getAttribute('__GLIDE_SOURCE_ATTR__');
      // A remount after a save can move every stamp, so another element may now carry the old one.
      // With the same stamped elements, the selection is the element in its place.
      var replacement = selectedSlot && selectedSlot.index >= 0 && selectedSlot.count === all.length ? all[selectedSlot.index] : null;
      if (!replacement && src) {
        for (var i = 0; i < all.length; i++) {
          if (all[i].getAttribute('__GLIDE_SOURCE_ATTR__') === src) {
            replacement = all[i];
            break;
          }
        }
      }
      selected = replacement;
      if (selected) selected.setAttribute('__GLIDE_SELECTED_ATTR__', '');
      else window.parent.postMessage({ type: 'glide:clear-selection' }, '*');
    }
    if (hovered && hovered.isConnected === false) {
      var src = hovered.getAttribute('__GLIDE_SOURCE_ATTR__');
      var replacement = null;
      if (src) {
        for (var i = 0; i < all.length; i++) {
          if (all[i].getAttribute('__GLIDE_SOURCE_ATTR__') === src) {
            replacement = all[i];
            break;
          }
        }
      }
      hovered = replacement;
      if (!hovered) window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
  };

  // Components that hold el, innermost first. React keeps each component's props on its
  // fiber, and the __GLIDE_SOURCE_ATTR__ prop there is where that component is used, not where it is defined.
  function glideComponentName(type) {
    if (!type) return 'Component';
    for (var depth = 0; type && depth < 8; type = type.type, depth++) {
      var name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name));
      if (typeof name === 'string' && name) return name.slice(0, 128);
    }
    return 'Component';
  }
  function glideRootElement(fiber) {
    for (var child = fiber.child, depth = 0; child && depth < 50; child = child.child, depth++) {
      if (typeof child.type === 'string') return child.stateNode;
    }
    return null;
  }
  function glideOwners(el) {
    var owners = [];
    try {
      var key = Object.keys(el).find(function(name) { return name.indexOf('__reactFiber$') === 0; });
      if (!key) return owners;
      // React's development build records the component that created each element. The definition of
      // that component holds el, also when el is not its root, and also when el is passed to another
      // component as a child. A production build has no record: only a component whose root is el is found.
      var host = el[key];
      var propsKey = key.replace('__reactFiber$', '__reactProps$');
      if (host.alternate && host.memoizedProps !== el[propsKey] && host.alternate.memoizedProps === el[propsKey]) {
        host = host.alternate;
      }
      var dev = '_debugOwner' in host;
      // A className reaches el through a further component only if that component has the same root.
      var anchor = el;
      for (var fiber = dev ? host._debugOwner : host.return, depth = 0; fiber && depth < 50 && owners.length < 6;
        fiber = dev ? fiber._debugOwner : fiber.return, depth++) {
        if (!dev && typeof fiber.type === 'string') break;
        var props = fiber.memoizedProps;
        if (!fiber.type || !props || typeof props !== 'object') { if (dev) break; continue; }
        var root = glideRootElement(fiber);
        if (root !== anchor && (owners.length || !dev)) break;
        var stamp = props['__GLIDE_SOURCE_ATTR__'];
        // A component that library code created has no usage in source to edit.
        if (typeof stamp !== 'string') { if (dev) break; continue; }
        if (owners.length && owners[owners.length - 1].source === stamp) continue;
        anchor = root;
        var simple = Object.create(null);
        Object.keys(props).slice(0, 100).forEach(function(name) {
          var value = props[name];
          if (name.length <= 128 && name !== 'children' && name !== 'className' && name !== '__GLIDE_SOURCE_ATTR__' && name.indexOf('data-gl-') !== 0
            && ((typeof value === 'string' && value.length <= 256) || typeof value === 'number' || typeof value === 'boolean' || value === null)) simple[name] = value;
        });
        owners.push({ name: glideComponentName(fiber.type), source: stamp, props: simple, root: root === el });
      }
    } catch (e) { /* Owner data is optional; selection works without it. */ }
    return owners;
  }

  // Reports an element to the editor: its source, instance, bounds and the computed styles the inspector reads.
  function sendMsg(type, el, isShift, refresh) {
    if (type === 'glide:element-selected') rememberSlot(el);
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var computedStyles = {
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
      tagName: el.tagName.toLowerCase(),
      display: cs.display,
      flexDirection: cs.flexDirection,
      justifyContent: cs.justifyContent,
      alignItems: cs.alignItems,
      flexWrap: cs.flexWrap,
      gap: cs.gap,
      rowGap: cs.rowGap,
      columnGap: cs.columnGap,
      marginTop: cs.marginTop,
      marginBottom: cs.marginBottom,
      marginLeft: cs.marginLeft,
      marginRight: cs.marginRight,
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
      paddingLeft: cs.paddingLeft,
      paddingRight: cs.paddingRight,
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      translate: cs.translate,
      lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing,
      textAlign: cs.textAlign,
      textDecoration: cs.textDecoration,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      background: cs.background,
      backgroundImage: cs.backgroundImage,
      opacity: cs.opacity,
      borderColor: cs.borderColor,
      borderWidth: cs.borderWidth,
      borderRadius: cs.borderRadius,
      boxShadow: cs.boxShadow,
      transform: cs.transform,
      width: cs.width,
      height: cs.height,
      position: cs.position,
      top: cs.top,
      left: cs.left,
      flex: cs.flex,
      flexGrow: cs.flexGrow,
      alignSelf: cs.alignSelf,
      inlineStyle: (el.getAttribute && el.getAttribute('style')) || ''
    };
    window.parent.postMessage({
      type: 'glide:overlay',
      source: getElId(el),
      instanceId: elementInstances.identify(el),
      isUnstamped: !el.hasAttribute('__GLIDE_SOURCE_ATTR__'),
      isShift: !!isShift,
      refresh: !!refresh,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      isHover: type === 'glide:element-hovered',
      owners: type === 'glide:element-hovered' ? [] : glideOwners(el),
      computedStyles: computedStyles,
      sizing: type === 'glide:element-selected' ? previewSizing(el, cs) : null,
      textEditable: el instanceof HTMLElement && !el.children.length
        && !/^(input|textarea|select|script|style)$/.test(el.localName)
        && Array.prototype.some.call(el.childNodes, function(node) { return node.nodeType === 3; }),
      textContent: getElementTextContent(el)
    }, '*');
  }

  function selectPointerElement(target, isShift) {
    if (!isShift) {
      var old = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
      for (var i = 0; i < old.length; i++) {
        old[i].removeAttribute('__GLIDE_SELECTED_ATTR__');
      }
    }

    if (isShift && target.hasAttribute('__GLIDE_SELECTED_ATTR__')) {
      deselectElement(target);
    } else {
      selected = target;
      target.setAttribute('__GLIDE_SELECTED_ATTR__', '');
      sendMsg('glide:element-selected', target, isShift);
    }
  }

  document.addEventListener('pointerdown', function(e) {
    if (interactionMode) return;
    workbenchDrag.clearClick();
    if (e.target.isContentEditable) return;
    var selectTarget = resolveElementAtPoint(e.clientX, e.clientY);
    if (!selectTarget || !e.isPrimary || e.button !== 0) return;
    if (!workbenchDrag.begin(e, selectTarget, function() { selectPointerElement(selectTarget, false); })) {
      selectPointerElement(selectTarget, !!e.shiftKey);
    }
    e.preventDefault();
    e.stopPropagation();
  }, true);

  document.addEventListener('pointermove', function(e) {
    if (interactionMode) return;
    if (workbenchDrag.move(e)) return;
    var el = resolveElementAtPoint(e.clientX, e.clientY);
    if (el) {
      if (hovered !== el || hoveredFromLayer) {
        if (hovered) hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
        hovered = el;
        hoveredFromLayer = false;
        el.setAttribute('__GLIDE_HOVER_ATTR__', '');
        sendMsg('glide:element-hovered', el);
      }
    } else if (hovered) {
      hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
      hovered = null;
      hoveredFromLayer = false;
      window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
  }, true);

  document.addEventListener('pointerup', function(e) {
    if (interactionMode) return;
    workbenchDrag.end(e);
  }, true);

  document.addEventListener('lostpointercapture', function(e) { workbenchDrag.cancel(e.pointerId); }, true);
  document.addEventListener('pointercancel', function(e) { workbenchDrag.cancel(e.pointerId); }, true);

  document.addEventListener('contextmenu', function(e) {
    if (interactionMode) return;
    // ── CST CONTEXTMENU DETECTION ─────────────────────────────────────
    var target = e.target;
    if (target.nodeType === 3) target = target.parentNode;
    // Try sourceAttr walk-up first
    var srcEl = target && target.closest && target.closest('[__GLIDE_SOURCE_ATTR__]');
    if (!srcEl) {
      // CST fallback
      srcEl = resolveElementAtPoint(e.clientX, e.clientY, false);
      if (srcEl && (srcEl === document.body || srcEl === document.documentElement)) srcEl = null;
    }
    if (srcEl) {
      e.preventDefault();
      var layerStack = [];
      var curr = srcEl;
      while (curr && curr !== document.body && curr !== document.documentElement) {
        if (curr.hasAttribute && curr.hasAttribute('__GLIDE_SOURCE_ATTR__')) {
          var src = curr.getAttribute('__GLIDE_SOURCE_ATTR__') || '';
          var tagName = (curr.tagName || '').toLowerCase();
          var name = curr.getAttribute('data-gl-name') || tagName;
          layerStack.push({ source: src, tagName: tagName, name: name });
        }
        curr = curr.parentElement;
      }
      window.parent.postMessage({
        type: 'glide:contextmenu',
        source: getElId(srcEl),
        clientX: e.clientX,
        clientY: e.clientY,
        layerStack: layerStack
      }, '*');
    }
  }, true);

  document.addEventListener('click', function(e) {
    if (workbenchDrag.consumeClick(e)) return;
    if (interactionMode || e.target.isContentEditable) return;
    var target = e.target;
    if (target.nodeType === 3) target = target.parentNode;
    var el = target && target.closest && target.closest('[__GLIDE_SOURCE_ATTR__]');
    if (!el) el = resolveElementAtPoint(e.clientX, e.clientY, false);
    var isShift = e.shiftKey || e.ctrlKey || e.metaKey;
    if (el) {
      e.preventDefault();
      e.stopPropagation();
    } else {
      var old = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
      for (var i = 0; i < old.length; i++) {
        old[i].removeAttribute('__GLIDE_SELECTED_ATTR__');
      }
      selected = null;
      window.parent.postMessage({ type: 'glide:clear-selection' }, '*');
    }
  }, true);

  document.addEventListener('dblclick', function(e) {
    if (interactionMode || e.target.isContentEditable) return;
    var el = resolveElementAtPoint(e.clientX, e.clientY);
    if (el) {
      e.preventDefault();
      e.stopPropagation();
      var old = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
      for (var i = 0; i < old.length; i++) {
        old[i].removeAttribute('__GLIDE_SELECTED_ATTR__');
      }
      selected = el;
      el.setAttribute('__GLIDE_SELECTED_ATTR__', '');
      sendMsg('glide:element-selected', el, false);

      var textVal = getElementTextContent(el);
      // Rich text/container edits need a source-aware operation; contentEditable
      // would flatten their nested markup before a source write can validate it.
      if (el instanceof HTMLElement && typeof textVal === 'string' && textVal.trim() && el.children.length === 0) {
        var originalText = el.textContent;
        var originalContentEditable = el.getAttribute('contenteditable');
        el.contentEditable = 'plaintext-only';
        el.focus();

        // Select all text content
        var range = document.createRange();
        range.selectNodeContents(el);
        var sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }

        // Add visual indicator styling
        var prevOutline = el.style.outline;
        var prevOutlineOffset = el.style.outlineOffset;
        el.style.outline = '2px dashed #38bdf8';
        el.style.outlineOffset = '2px';

        window.__glide_inline_editing__ = el;

        var finished = false;
        function commitInlineEdit() {
          if (finished) return;
          finished = true;
          if (originalContentEditable === null) el.removeAttribute('contenteditable');
          else el.setAttribute('contenteditable', originalContentEditable);
          el.style.outline = prevOutline;
          el.style.outlineOffset = prevOutlineOffset;
          window.__glide_inline_editing__ = null;

          var newText = el.textContent ? el.textContent.trim() : '';
          var src = (el.getAttribute && el.getAttribute('__GLIDE_SOURCE_ATTR__')) || el.getAttribute('data-gl-source') || getElId(el);
          if (newText !== (originalText ? originalText.trim() : '')) {
            // The edit is trimmed, but an edge space that separates the text from adjacent page text is a word break.
            var value = newText, before = el.previousSibling, after = el.nextSibling;
            if (value && (originalText || '').charAt(0) === ' ' && before && before.nodeType === 3 && (before.nodeValue || '').slice(-1).trim()) value = ' ' + value;
            if (value && (originalText || '').slice(-1) === ' ' && after && after.nodeType === 3 && (after.nodeValue || '').charAt(0).trim()) value += ' ';
            window.parent.postMessage({
              type: 'glide:inline-text-edit',
              source: src,
              instanceId: elementInstances.identify(el),
              previousValue: originalText || '',
              value: value
            }, '*');
          } else if (el.textContent !== originalText) {
            el.textContent = originalText;
          }
        }

        el.addEventListener('blur', function onBlur() {
          commitInlineEdit();
          el.removeEventListener('blur', onBlur);
        });

        el.addEventListener('keydown', function onKeyDown(ev) {
          if (ev.key === 'Enter' && !ev.shiftKey) {
            ev.preventDefault();
            el.blur();
            el.removeEventListener('keydown', onKeyDown);
          }
          if (ev.key === 'Escape') {
            ev.preventDefault();
            el.textContent = originalText;
            el.blur();
            el.removeEventListener('keydown', onKeyDown);
          }
        });
      }
    }
  }, true);

  function getEditorUrl() {
    return (window.location.ancestorOrigins && window.location.ancestorOrigins[0]) || document.referrer;
  }

  installCanvasGestureForwarding(window, {
    enabled: function() { return editorShortcuts && !interactionMode; },
    editorUrl: getEditorUrl,
    selectedAttribute: '__GLIDE_SELECTED_ATTR__',
    navigationKey: canvasNavigationKey,
    trustedMessage: trustedWindowMessage,
  });

  window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && workbenchDrag.cancel()) {
      e.preventDefault();
      return;
    }
    var action = editorShortcuts && !interactionMode && editorShortcut(e);
    if (action) {
      e.preventDefault();
      window.parent.postMessage({ type: 'glide:editor-shortcut', action: action }, '*');
    }
  });

  window.addEventListener('message', function(e) {
    // The editor may have another origin than this page. The referrer names it only until
    // the page navigates; ancestorOrigins names the embedding page for the whole session.
    if (!trustedWindowMessage(e, window.parent, getEditorUrl())) return;
    if (!e.data) return;
    if (e.data.type === 'glide:enable-editor-shortcuts') editorShortcuts = true;
    if (e.data.type === 'glide:workbench-select-point') {
      if (!interactionMode && Number.isFinite(e.data.x) && Number.isFinite(e.data.y)) {
        var hit = resolveElementAtPoint(e.data.x, e.data.y);
        if (hit) selectPointerElement(hit, !!e.data.isShift);
      }
      return;
    }
    if (e.data.type === 'glide:refresh-inspector-selection') {
      var refreshed = elementInstances.find(e.data.instanceId);
      if (refreshed?.hasAttribute('__GLIDE_SELECTED_ATTR__')) sendMsg('glide:element-selected', refreshed, false, true);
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
      var point = getAnnotationPoint(window, '__GLIDE_SOURCE_ATTR__', e.data.point, target);
      window.parent.postMessage({ type: 'glide:annotation-point-result', requestId: e.data.requestId, point }, e.origin);
      return;
    }
    if (e.data.type === 'glide:inspector-rules') {
      var inspected = elementInstances.find(e.data.instanceId);
      var stylesheets = [];
      window.parent.postMessage({ type: 'glide:inspector-rules-result', requestId: e.data.requestId,
        rules: inspected ? inspectorRules(window, inspected, stylesheets) : [], stylesheets }, e.origin);
      return;
    }
    if (e.data.type === 'glide:workbench-landings') {
      var moving = e.data.instanceId && elementInstances.find(e.data.instanceId);
      var candidates = moving && !interactionMode
        ? canvasLandings(window, moving, e.data.x, e.data.y, '__GLIDE_SOURCE_ATTR__', elementInstances.identify)
        : [];
      var absolute = moving && !interactionMode && e.data.measureAbsolute ? canvasAbsoluteBasis(window, moving) : undefined;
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
    if (e.data.type === 'glide:query') {
      var answer = null;
      try {
        answer = createFrameQueries(window, { source: '__GLIDE_SOURCE_ATTR__', selected: '__GLIDE_SELECTED_ATTR__', hover: '__GLIDE_HOVER_ATTR__' })(e.data.query, e.data.payload);
      } catch (_) {}
      window.parent.postMessage({ type: 'glide:query-result', id: e.data.id, result: answer }, '*');
      return;
    }
    if (e.data.type === 'glide:set-interaction-mode') {
      interactionMode = !!e.data.enabled;
      if (interactionMode) workbenchDrag.setTarget(null, '', 0);
      if (document.documentElement) {
        if (interactionMode) document.documentElement.removeAttribute('data-glide-design-mode');
        else document.documentElement.setAttribute('data-glide-design-mode', '');
      }
      if (interactionMode) {
        if (hovered) hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
        hovered = null;
        var marked = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
        for (var m = 0; m < marked.length; m++) marked[m].removeAttribute('__GLIDE_SELECTED_ATTR__');
      } else if (selected && selected.isConnected !== false) {
        selected.setAttribute('__GLIDE_SELECTED_ATTR__', '');
        sendMsg('glide:element-selected', selected, false, true);
      }
      return;
    }
    if (e.data.type === 'glide:optimistic-text') {
      var textTarget = e.data.instanceId ? elementInstances.find(e.data.instanceId) : resolveElementById(e.data.source || e.data.id);
      if (textTarget && typeof e.data.value === 'string') {
        if (e.data.channel === 'staged') previewOverrides.previewText(textTarget, e.data.value, e.data.previousValue);
        else previewOverrides.writeText(textTarget, e.data.value);
      }
    }
    if (e.data.type === 'glide:clear-text-preview') previewOverrides.clearText(e.data.keep);
    if (e.data.type === 'glide:preview-style' || e.data.type === 'glide:clear-preview') {
      var previewSource = e.data.sourceId || e.data.id;
      var previewTarget = e.data.instanceId ? elementInstances.find(e.data.instanceId) : resolveElementById(previewSource);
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


    function resolveElementById(targetId) {
      if (!targetId) return null;
      // A repeated JSX template has several DOM instances. Keep the clicked one.
      if (selected && selected.isConnected && selected.getAttribute('__GLIDE_SOURCE_ATTR__') === targetId) return selected;
      var pcst = '__glide_cst_';
      if (targetId.indexOf(pcst) === 0) {
        try { return document.querySelector(targetId.slice(pcst.length)); } catch(err) {}
      }
      // 1. Exact data-gl-source match
      try {
        var exact = document.querySelector('[__GLIDE_SOURCE_ATTR__="' + targetId.replace(/"/g, '\\"') + '"]');
        if (exact) return exact;
      } catch(err) {}
      // 2. Normalized path match (casing, backslashes vs forward slashes)
      var normTarget = targetId.replace(/\\/g, '/').toLowerCase();
      var allStamped = document.querySelectorAll('[__GLIDE_SOURCE_ATTR__]');
      for (var i = 0; i < allStamped.length; i++) {
        var s = (allStamped[i].getAttribute('__GLIDE_SOURCE_ATTR__') || '').replace(/\\/g, '/').toLowerCase();
        if (s === normTarget) return allStamped[i];
      }
      // Never resolve by line/column alone: unrelated files share coordinates.
      return null;
    }

    if (e.data.type === 'glide:select-element-by-id') {
      var el = e.data.instanceId ? elementInstances.find(e.data.instanceId) : resolveElementById(e.data.id);
      var isShift = e.data.isShift;
      if (el) {
        if (!isShift) {
          var old = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
          for (var i = 0; i < old.length; i++) {
            old[i].removeAttribute('__GLIDE_SELECTED_ATTR__');
          }
        }
        if (isShift && el.hasAttribute('__GLIDE_SELECTED_ATTR__')) {
          deselectElement(el);
        } else {
          selected = el;
          el.setAttribute('__GLIDE_SELECTED_ATTR__', '');
          if (e.data.scrollIntoView) el.scrollIntoView({ behavior: 'instant', block: 'nearest' });
          sendMsg('glide:element-selected', el, isShift);
        }
      }
    }
    if (e.data.type === 'glide:hover-element-by-id') {
      var el = e.data.instanceId ? elementInstances.find(e.data.instanceId) : resolveElementById(e.data.id);
      if (el) {
        if (hovered && hovered !== el) {
          hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
        }
        hovered = el;
        hoveredFromLayer = true;
        el.setAttribute('__GLIDE_HOVER_ATTR__', '');
        sendMsg('glide:element-hovered', el, false);
      }
    }
    if (e.data.type === 'glide:hover-element-exit') {
      // Leaving a layer row can be delivered after the canvas has reported a new hover.
      if (!hoveredFromLayer) return;
      hoveredFromLayer = false;
      if (hovered) {
        hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
        hovered = null;
      }
      window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
    if (e.data.type === 'glide:clear-selection') {
      var old = document.querySelectorAll('[__GLIDE_SELECTED_ATTR__]');
      for (var i = 0; i < old.length; i++) {
        old[i].removeAttribute('__GLIDE_SELECTED_ATTR__');
      }
      selected = null;
    }
  });
  document.addEventListener('dragstart', function(e) {
    if (interactionMode) return;
    // Prevent native dragging of buttons, links, images, etc. inside the iframe
    e.preventDefault();
  }, true);

  document.addEventListener('pointerleave', function(e) {
    if (interactionMode) return;
    if (hovered) {
      hovered.removeAttribute('__GLIDE_HOVER_ATTR__');
      hovered = null;
      window.parent.postMessage({ type: 'glide:element-hover-exit' }, '*');
    }
  }, true);

  // The page scrolls on the compositor, ahead of any message to the editor, so chrome drawn by the
  // editor trails the content. While the page scrolls it outlines the selection itself and the editor
  // hides its chrome; the chrome returns at the settled position.
  var scrollIdle = null;
  window.addEventListener('scroll', function() {
    if (interactionMode) return;
    if (scrollIdle === null) {
      document.documentElement.setAttribute('data-glide-scrolling', '');
      window.parent.postMessage({ type: 'glide:preview-scrolling', active: true }, '*');
    } else {
      clearTimeout(scrollIdle);
    }
    scrollIdle = setTimeout(function() {
      scrollIdle = null;
      document.documentElement.removeAttribute('data-glide-scrolling');
      if (selected) sendMsg('glide:element-selected', selected, false, true);
      window.parent.postMessage({ type: 'glide:preview-scrolling', active: false }, '*');
    }, 120);
    if (hovered) sendMsg('glide:element-hovered', hovered);
  }, true);

  // Sync selection/hover outline on window resize events
  window.addEventListener('resize', function() {
    if (selected) {
      sendMsg('glide:element-selected', selected, false, true);
    }
    if (hovered) {
      sendMsg('glide:element-hovered', hovered);
    }
  });

  // Real-time selection outline alignment loop
  var lastSentRect = null;
  function updateSelectionLoop() {
    if (selected && selected.isConnected !== false && !interactionMode && scrollIdle === null) {
      var r = selected.getBoundingClientRect();
      if (!lastSentRect ||
          lastSentRect.left !== r.left ||
          lastSentRect.top !== r.top ||
          lastSentRect.width !== r.width ||
          lastSentRect.height !== r.height) {
        lastSentRect = { left: r.left, top: r.top, width: r.width, height: r.height };
        sendMsg('glide:element-selected', selected, false, true);
      }
    } else {
      lastSentRect = null;
    }
    requestAnimationFrame(updateSelectionLoop);
  }
  requestAnimationFrame(updateSelectionLoop);

  // Ignore our highlight bookkeeping and coalesce application updates once per
  // animation frame. Telemetry must never feed back into another DOM refresh.
  if (typeof MutationObserver !== 'undefined') {
    var mutationFrame = null;
    var treeDirty = false;
    // Stamped elements were added or removed, or stamps moved: the source was re-rendered. A class change may be the
    // editor's preview, and a <style> swap is Tailwind's CSS update; neither means the stamps are current.
    var stampsDirty = false;
    function stamped(node) {
      return node.nodeType === 1 && (node.hasAttribute('__GLIDE_SOURCE_ATTR__') || !!node.querySelector('[__GLIDE_SOURCE_ATTR__]'));
    }
    function rendersSource(record) {
      if (record.type === 'attributes') return record.attributeName === '__GLIDE_SOURCE_ATTR__';
      return record.type === 'childList' && (Array.prototype.some.call(record.addedNodes || [], stamped)
        || Array.prototype.some.call(record.removedNodes || [], stamped));
    }
    var observer = new MutationObserver(function(records) {
      var relevant = false;
      records.forEach(function(record) {
        if (record.type === 'attributes' && (record.attributeName === '__GLIDE_HOVER_ATTR__' || record.attributeName === '__GLIDE_SELECTED_ATTR__' || record.attributeName === 'data-glide-design-mode' || record.attributeName === 'data-glide-scrolling')) return;
        var target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (target && ((target.id || '').indexOf('__glide_') === 0 || (target.closest && target.closest('[data-glide-bridge]')))) return;
        relevant = true;
        if (record.type !== 'attributes' || record.attributeName === '__GLIDE_SOURCE_ATTR__' || record.attributeName === 'class' || record.attributeName === 'data-gl-name') treeDirty = true;
        if (rendersSource(record)) stampsDirty = true;
      });
      if (!relevant || mutationFrame !== null) return;
      mutationFrame = requestAnimationFrame(function() {
        mutationFrame = null;
        if (window.__glide_inline_editing__) return;
        sendReadyState();
        // The tree goes first: it tells the editor the page re-rendered, so the stamps that follow are current.
        if (treeDirty) { treeDirty = false; sendDOMTree(stampsDirty); stampsDirty = false; }
        window.__glide_update_selection_node__();
        if (selected && !interactionMode) sendMsg('glide:element-selected', selected, false, true);
        if (hovered && !interactionMode) sendMsg('glide:element-hovered', hovered);
      });
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true
    });
  }

  // Start polling to send ready state as soon as elements exist
  readyInterval = setInterval(sendReadyState, 200);
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    sendReadyState();
  } else {
    window.addEventListener('DOMContentLoaded', sendReadyState);
  }
}
