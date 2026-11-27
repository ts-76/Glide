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

/** Serialized into the preview bridge as well as used by the React editor. */
export function isAutoLayoutShortcut(event: KeyboardEvent): boolean {
  return event.shiftKey && event.key.toLowerCase() === 'a' && !event.defaultPrevented
    && !event.altKey && !event.ctrlKey && !event.metaKey && !event.repeat && !event.isComposing
    && !(event.target instanceof Element
      && event.target.closest('input, textarea, select, [contenteditable], [role="combobox"]'));
}

export interface PreviewSizing {
  mainAxis: 'width' | 'height' | null;
  width: string;
  height: string;
  flexGrow: string;
  flexBasis: string;
}

/** Read authored dimensions before computed styles resolve them to pixels. */
export function previewSizing(element: HTMLElement | SVGElement, computed: CSSStyleDeclaration): PreviewSizing {
  const parent = element.parentElement && window.getComputedStyle(element.parentElement);
  const inFlex = !!parent?.display.includes('flex') && !['absolute', 'fixed'].includes(computed.position);
  const mainAxis = inFlex && parent
    ? parent.flexDirection.startsWith('row') === parent.writingMode.startsWith('horizontal') ? 'width' : 'height'
    : null;
  const { width = '', height = '', flexGrow = '', flexBasis = '' } = element.style || {};
  return { mainAxis, width, height, flexGrow, flexBasis };
}

/** Recognize new wrappers and the inline-only wrappers emitted before they were marked. */
export function isPreviewAutoLayoutWrapper(element: HTMLElement, source: string, hover: string, selected: string): boolean {
  if (element.localName !== 'div') return false;
  const marker = 'data-gl-auto-layout';
  const allowed = ['style', marker, source, hover, selected];
  return element.getAttributeNames().every(name => allowed.includes(name))
    && (element.getAttribute(marker) === '' || element.style.display === 'flex'
      && ['row', 'column', 'row-reverse', 'column-reverse'].includes(element.style.flexDirection));
}
