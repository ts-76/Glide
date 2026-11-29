/** Matched, workspace-addressable CSS rules. The server rechecks file identity and selector. */
export interface InspectorRule {
  file: string;
  selector: string;
  media: string | null;
  matchesViewport?: true;
}

export function inspectorRules(win: Window, element: Element, stylesheets?: string[]): InspectorRule[] {
  const result: InspectorRule[] = [];
  const seen = new Set<string>();
  function add(rules: CSSRuleList, file: string, media: string | null, matchesViewport = false) {
    for (const rule of Array.from(rules)) {
      if (result.length >= 60) return;
      if (!media && rule.type === 4) {
        const mediaRule = rule as CSSMediaRule;
        const matchesWidth = Array.from(mediaRule.media).some(query =>
          /[\s(](?:(?:min|max)-)?width(?=[\s:)=<>])/i.test(query) && win.matchMedia(query).matches);
        add(mediaRule.cssRules, file, mediaRule.conditionText, matchesWidth);
      } else if (rule.type === 1) {
        const selector = (rule as CSSStyleRule).selectorText;
        if (!selector || selector.length > 1024) continue;
        try {
          if (element.matches(selector)) {
            const key = JSON.stringify([file, selector, media]);
            if (!seen.has(key)) result.push({ file, selector, media, ...(matchesViewport && { matchesViewport: true }) });
            seen.add(key);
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
    if (!/\.css$/i.test(file) || file.length > 2048) continue;
    try {
      const rules = sheet.cssRules;
      if (stylesheets && stylesheets.length < 60 && !stylesheets.includes(file)) stylesheets.push(file);
      add(rules, file, null);
    } catch { /* Cross-origin or inaccessible stylesheet. */ }
  }
  return result;
}
