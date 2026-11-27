export interface CanvasBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasLanding {
  id: string;
  rect: CanvasBox;
  layout: 'flex' | 'block' | null;
  insertion?: { id: string; position: 'before' | 'after' | 'inside'; line: CanvasBox; axis: 'x' | 'y' };
}

/** Runs inside the preview, so measurements include its real layout and scroll position. */
export function canvasLandings(win: Window, moving: Element, x: number, y: number,
  sourceAttribute: string, identify: (element: Element) => string): CanvasLanding[] {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= win.innerWidth || y >= win.innerHeight) return [];

  const bounds = (element: Element): CanvasBox => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  };
  const inside = (box: CanvasBox) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
  const size = { x: 'width', y: 'height' } as const;
  const cursor = { x, y };
  const visited = new Set<Element>();
  const candidates: CanvasLanding[] = [];
  const movingStyle = win.getComputedStyle(moving);
  const isBlock = (style: CSSStyleDeclaration) =>
    ['block', 'flow-root', 'flex', 'grid', 'list-item'].includes(style.display) && style.cssFloat === 'none';

  for (const hit of win.document.elementsFromPoint(x, y)) {
    for (let container: Element | null = hit; container && candidates.length < 12; container = container.parentElement) {
      if (visited.has(container)) break;
      visited.add(container);
      if (moving.contains(container) || !container.hasAttribute(sourceAttribute)) continue;
      const style = win.getComputedStyle(container);
      const flex = style.display === 'flex' || style.display === 'inline-flex';
      const block = container === moving.parentElement && ['block', 'flow-root'].includes(style.display)
        && style.columnCount === 'auto' && style.columnWidth === 'auto' && isBlock(movingStyle);
      if (!flex && !block && !container.childElementCount) continue;
      const rect = bounds(container);
      if (rect.width <= 0 || rect.height <= 0 || !inside(rect)) continue;
      const id = identify(container);
      const landing: CanvasLanding = { id, rect, layout: block ? 'block' : flex ? 'flex' : null };
      candidates.push(landing);
      if ((!flex && !block) || (flex && movingStyle.order !== '0')) continue;

      const row = flex && style.flexDirection.startsWith('row');
      const axis = row === style.writingMode.startsWith('horizontal') ? 'x' : 'y';
      const cross = axis === 'x' ? 'y' : 'x';
      const reversed = (flex && style.flexDirection.endsWith('-reverse')) !==
        (row ? style.direction === 'rtl' : style.writingMode.endsWith('-rl'));
      const sign = reversed ? -1 : 1;

      const slots = [];
      let supported = true;
      for (const child of container.children) {
        if (child === moving) continue;
        const css = win.getComputedStyle(child);
        if (css.display === 'none' || css.position === 'absolute' || css.position === 'fixed') continue;
        if (!child.hasAttribute(sourceAttribute) || css.display === 'contents'
            || (flex && css.order !== '0') || (block && !isBlock(css))) {
          supported = false;
          break;
        }
        const box = bounds(child);
        if (box.width > 0 && box.height > 0) slots.push({ child, box });
      }
      if (!supported || (block && !slots.length)) continue;

      const distanceToBand = (box: CanvasBox) =>
        Math.max(box[cross] - cursor[cross], cursor[cross] - box[cross] - box[size[cross]], 0);
      let band = slots;
      const wraps = flex && style.flexWrap !== 'nowrap';
      if (wraps && slots.length) {
        const closest = slots.reduce((nearest, item) =>
          distanceToBand(item.box) < distanceToBand(nearest.box) ? item : nearest);
        band = slots.filter(({ box }) => box[cross] < closest.box[cross] + closest.box[size[cross]]
          && box[cross] + box[size[cross]] > closest.box[cross]);
      }
      const index = band.findIndex(({ box }) => sign * cursor[axis] < sign * (box[axis] + box[size[axis]] / 2));
      const before = index < 0 ? band.at(-1) : band[index - 1];
      const after = index < 0 ? undefined : band[index];
      const anchor = after ?? before;
      const beforeEdge = before && before.box[axis] + (reversed ? 0 : before.box[size[axis]]);
      const afterEdge = after && after.box[axis] + (reversed ? after.box[size[axis]] : 0);
      const edge = beforeEdge !== undefined && afterEdge !== undefined ? (beforeEdge + afterEdge) / 2
        : (beforeEdge ?? afterEdge ?? rect[axis] + (reversed ? rect[size[axis]] - 4 : 4));
      if (block && anchor) landing.rect = slots.find(({ box }) => inside(box))?.box ?? anchor.box;
      const crossBox = wraps && anchor ? anchor.box : landing.rect;
      const inset = wraps ? 0 : 3;
      const crossStart = crossBox[cross] + inset;
      const crossSize = Math.max(1, crossBox[size[cross]] - inset * 2);
      landing.insertion = {
        id: anchor ? identify(anchor.child) : id,
        position: after ? 'before' : before ? 'after' : 'inside',
        axis,
        line: axis === 'x' ? { x: edge, y: crossStart, width: 0, height: crossSize }
          : { x: crossStart, y: edge, width: crossSize, height: 0 },
      };
    }
  }
  return candidates;
}

export interface CanvasAbsoluteBasis {
  origin: { x: number; y: number };
  horizontal: { x: number; y: number };
  vertical: { x: number; y: number };
  width?: string;
  height?: string;
}

export interface CanvasPlacement {
  candidates: CanvasLanding[];
  absolute?: CanvasAbsoluteBasis;
}

/** Measure the actual containing block once, at drop, and restore the authored inline style synchronously. */
export function canvasAbsoluteBasis(win: Window, element: Element): CanvasAbsoluteBasis | undefined {
  if (!(element instanceof HTMLElement)) return undefined;
  const oldStyle = element.getAttribute('style');
  const computed = win.getComputedStyle(element);
  const fromWidth = element.offsetWidth;
  const fromHeight = element.offsetHeight;
  const subtract = (values: string[]) => computed.boxSizing === 'border-box' ? 0 :
    values.reduce((total, value) => total + (parseFloat(value) || 0), 0);
  const width = computed.width.endsWith('px') ? computed.width : `${Math.max(0, fromWidth -
    subtract([computed.paddingLeft, computed.paddingRight, computed.borderLeftWidth, computed.borderRightWidth]))}px`;
  const height = computed.height.endsWith('px') ? computed.height : `${Math.max(0, fromHeight -
    subtract([computed.paddingTop, computed.paddingBottom, computed.borderTopWidth, computed.borderBottomWidth]))}px`;
  const set = (name: string, value: string) => element.style.setProperty(name, value, 'important');
  const point = () => {
    const { x, y } = element.getBoundingClientRect();
    return { x, y };
  };
  try {
    set('position', 'absolute');
    set('right', 'auto');
    set('bottom', 'auto');
    set('left', '0px');
    set('top', '0px');
    set('translate', 'none');
    const lockWidth = Math.abs(element.offsetWidth - fromWidth) > 1;
    if (lockWidth) set('width', width);
    const lockHeight = Math.abs(element.offsetHeight - fromHeight) > 1;
    if (lockHeight) set('height', height);
    const origin = point();
    set('left', '100px');
    const horizontal = point();
    set('left', '0px');
    set('top', '100px');
    const vertical = point();
    return {
      origin, horizontal: { x: (horizontal.x - origin.x) / 100, y: (horizontal.y - origin.y) / 100 },
      vertical: { x: (vertical.x - origin.x) / 100, y: (vertical.y - origin.y) / 100 },
      ...(lockWidth && { width }), ...(lockHeight && { height }),
    };
  } finally {
    if (oldStyle === null) element.removeAttribute('style');
    else element.setAttribute('style', oldStyle);
  }
}
