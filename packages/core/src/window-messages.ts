/** Shared by the shell and both injected bridges; no runtime imports. */
export function trustedWindowMessage(event: { source: unknown; origin: string; data: any }, source: unknown, url: string, base?: string): boolean {
  if (!source || event.source !== source || !url) return false;
  try {
    const origin = new URL(url, base).origin;
    if (origin === 'null' || event.origin !== origin) return false;
  } catch { return false; }
  const data = event.data;
  return !!data && typeof data === 'object' && !Array.isArray(data)
    && typeof data.type === 'string' && data.type.startsWith('glide:') && data.type.length <= 80;
}

export type EditorShortcut = 'auto-layout' | 'undo' | 'redo'
  | 'delete' | 'duplicate' | 'group' | 'ungroup' | 'copy' | 'paste'
  | 'frame' | 'rectangle' | 'text' | 'cancel-tool';

/** Serialized into the preview bridge as well as used by the React editor. */
export function editorShortcut(event: KeyboardEvent): EditorShortcut | undefined {
  if (event.defaultPrevented || event.altKey || event.repeat || event.isComposing
      || event.target instanceof Element
      && event.target.closest('input, textarea, select, [contenteditable], [role="combobox"]')) return;
  const key = event.key.toLowerCase();
  if (!event.ctrlKey && !event.metaKey) {
    if (event.shiftKey && key === 'a') return 'auto-layout';
    if (event.shiftKey) return;
    if (key === 'delete' || key === 'backspace') return 'delete';
    if (key === 'f') return 'frame';
    if (key === 'r') return 'rectangle';
    if (key === 't') return 'text';
    if (key === 'escape') return 'cancel-tool';
  } else {
    if (key === 'g') return event.shiftKey ? 'ungroup' : 'group';
    if (!event.shiftKey) {
      if (key === 'd') return 'duplicate';
      if (key === 'c') return 'copy';
      if (key === 'v') return 'paste';
    }
    if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
    if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) return 'redo';
  }
}

export interface PreviewSizing {
  mainAxis: 'width' | 'height' | null;
  width: string;
  height: string;
  flexGrow: string;
  flexBasis: string;
}

/** Read sizing keywords and percentages before layout resolves them to pixels. */
export function previewSizing(element: HTMLElement | SVGElement, computed: CSSStyleDeclaration): PreviewSizing {
  const parent = element.parentElement && window.getComputedStyle(element.parentElement);
  const inFlex = !!parent?.display.includes('flex') && !['absolute', 'fixed'].includes(computed.position);
  const mainAxis = inFlex && parent
    ? parent.flexDirection.startsWith('row') === parent.writingMode.startsWith('horizontal') ? 'width' : 'height'
    : null;
  const { width = '', height = '', flexGrow = '', flexBasis = '' } = element.style || {};
  const styles = element.computedStyleMap?.();
  return {
    mainAxis,
    width: styles?.get('width')?.toString() || width,
    height: styles?.get('height')?.toString() || height,
    flexGrow: styles?.get('flex-grow')?.toString() || flexGrow,
    flexBasis: styles?.get('flex-basis')?.toString() || flexBasis,
  };
}

/** Recognize new wrappers and the inline-only wrappers emitted before they were marked. */
export function isPreviewAutoLayoutWrapper(element: HTMLElement, source: string, hover: string, selected: string): boolean {
  if (element.localName !== 'div') return false;
  const marker = 'data-gl-auto-layout';
  const marked = element.getAttribute(marker) === '';
  const allowed = ['style', marker, source, hover, selected, ...(marked ? ['class'] : [])];
  return element.getAttributeNames().every(name => allowed.includes(name))
    && (marked || element.style.display === 'flex'
      && ['row', 'column', 'row-reverse', 'column-reverse'].includes(element.style.flexDirection));
}
