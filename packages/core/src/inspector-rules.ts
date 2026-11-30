/** Matched, workspace-addressable CSS rules. The server rechecks file identity and selector. */
export interface InspectorRule {
  file: string;
  selector: string;
  media: string | null;
  matchesViewport?: true;
  /** Active non-width media still participates in the cascade. */
  matchesMedia?: true;
  /** Top-level arms that match this element, when the preview could test them. */
  matchedSelectors?: string[];
  cascade?: { properties: string[]; important: string[] };
  /** The original Tailwind entry is available and has no such selector. */
  generated?: true;
}

export function inspectorRules(win: Window, element: Element, stylesheets?: string[]): InspectorRule[] {
  const result: InspectorRule[] = [];
  const seen = new Map<string, InspectorRule>();
  // This function runs both as a module and as inlined bridge code.
  function matchingArms(selector: string) {
    if (!selector.includes(',')) return;
    const arms: string[] = [];
    let depth = 0;
    let start = 0;
    // Consume strings, comments and escapes before looking for separators.
    for (const match of selector.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|[()[\],]/g)) {
      const token = match[0];
      if (token === '(' || token === '[') depth++;
      if (token === ')' || token === ']') depth--;
      if (token === ',' && depth === 0) {
        arms.push(selector.slice(start, match.index).trim());
        start = match.index + 1;
      }
    }
    if (!arms.length) return;
    arms.push(selector.slice(start).trim());
    try {
      const matching = arms.filter(arm => element.matches(arm));
      return matching.length ? matching : undefined;
    } catch { return; }
  }

  function authoredTailwindSelectors(text: string, file: string): Set<string> | undefined {
    const tailwind = /@import\s+["']tailwindcss(?:[\/"'])|@tailwind\s+[\w-]+/;
    const encodedMap = text.match(/\/\*# sourceMappingURL=data:application\/json(?:;charset=[^;,]+)?;base64,([\w+/=]+)\s*\*\//)?.[1];
    let source = text;
    if (encodedMap) {
      try {
        const bytes = Uint8Array.from(win.atob(encodedMap), character => character.charCodeAt(0));
        const map = JSON.parse(new TextDecoder().decode(bytes));
        const filename = file.replace(/\\/g, '/').split('/').pop();
        const matching = map.sources.flatMap((name: string, index: number) =>
          name.replace(/\\/g, '/').split('/').pop() === filename ? [map.sourcesContent?.[index]] : []);
        if (matching.length !== 1 || typeof matching[0] !== 'string') return;
        source = matching[0];
      } catch { return; }
    }
    if (!tailwind.test(source)) return;
    try {
      const sheet = new CSSStyleSheet();
      // Constructable sheets ignore @import. Strip it before parsing.
      sheet.replaceSync(source.replace(/@import\s+[^;]+;|@tailwind\s+[\w-]+\s*;/g, ''));
      const selectors = new Set<string>();
      function collect(rules: CSSRuleList) {
        for (const rule of Array.from(rules)) {
          if (rule.type === 1) selectors.add((rule as CSSStyleRule).selectorText);
          if ('cssRules' in rule) collect((rule as CSSGroupingRule).cssRules);
        }
      }
      collect(sheet.cssRules);
      return selectors;
    } catch { return; }
  }

  function add(rules: CSSRuleList, file: string, media: string | null, authored: Set<string> | undefined, matchesViewport = false, matchesMedia = false) {
    for (const rule of Array.from(rules)) {
      if (result.length >= 60) return;
      if (!media && rule.type === 4) {
        const mediaRule = rule as CSSMediaRule;
        const matchesWidth = Array.from(mediaRule.media).some(query =>
          /[\s(](?:(?:min|max)-)?width(?=[\s:)=<>])/i.test(query) && win.matchMedia(query).matches);
        add(mediaRule.cssRules, file, mediaRule.conditionText, authored, matchesWidth, win.matchMedia(mediaRule.conditionText).matches);
      } else if (rule.type === 1) {
        const selector = (rule as CSSStyleRule).selectorText;
        if (!selector || selector.length > 1024) continue;
        try {
          if (element.matches(selector)) {
            const key = JSON.stringify([file, selector, media]);
            let match = seen.get(key);
            if (!match) {
              const matchedSelectors = matchingArms(selector);
              match = { file, selector, media,
                ...(matchedSelectors && { matchedSelectors }),
                ...(matchesViewport && { matchesViewport: true }),
                ...(matchesMedia && { matchesMedia: true }),
                ...(authored && !authored.has(selector) && { generated: true }),
              };
              seen.set(key, match);
              result.push(match);
            }
            const style = (rule as CSSStyleRule).style;
            if (style && !match.generated) {
              const properties = Array.from(style);
              match.cascade = {
                properties: [...new Set([...(match.cascade?.properties ?? []), ...properties])],
                important: [...new Set([...(match.cascade?.important ?? []),
                  ...properties.filter(name => style.getPropertyPriority(name) === 'important')])],
              };
            }
          }
        } catch { /* CSSOM selector is unavailable to matches(). */ }
      }
    }
  }

  for (const sheet of Array.from(win.document.styleSheets)) {
    const owner = sheet.ownerNode;
    const viteId = owner instanceof Element ? owner.getAttribute('data-vite-dev-id') : null;
    let file: string;
    if (viteId) file = viteId;
    else if (sheet.href) {
      const url = new URL(sheet.href, win.location.href);
      if (url.origin !== win.location.origin) continue;
      try {
        const pathname = decodeURIComponent(url.pathname).replace(/^\/__glide_proxy__/, '');
        file = pathname.startsWith('/@fs/') ? pathname.slice(5) : pathname.replace(/^\//, '');
      } catch { continue; }
    } else continue;
    if (!/\.(?:css|scss)$/i.test(file) || file.length > 2048) continue;
    try {
      const rules = sheet.cssRules;
      if (stylesheets && stylesheets.length < 60 && !stylesheets.includes(file)) stylesheets.push(file);
      const authored = /\.css$/i.test(file) && owner?.textContent
        ? authoredTailwindSelectors(owner.textContent, file) : undefined;
      add(rules, file, null, authored);
    } catch { /* Cross-origin or inaccessible stylesheet. */ }
  }
  return result;
}
