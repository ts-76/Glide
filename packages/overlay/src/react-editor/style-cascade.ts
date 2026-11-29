/** Parse the preview's inline style so CSSOM expands authored shorthands. */
export function inlineDeclarations(cssText?: string): CSSStyleDeclaration | undefined {
  if (!cssText) return;
  const style = document.createElement('div').style;
  style.cssText = cssText;
  return style;
}

export function inlineOverrides(
  inline: CSSStyleDeclaration | undefined, property: string, important: readonly string[] = [],
) {
  if (!inline) return false;
  return [property, 'all'].some(name => inline.getPropertyValue(name)
    && (!important.includes(property) || inline.getPropertyPriority(name) === 'important'));
}

export function declarationProperties(property: string, value: string) {
  const style = document.createElement('div').style;
  style.setProperty(property, value);
  return style.length ? Array.from(style) : [property];
}

const logical: Record<string, string> = { top: 'block-start', bottom: 'block-end', left: 'inline-start', right: 'inline-end' };
/** The physical property and its logical twin for horizontal writing: `padding-block` also sets `padding-top`. */
export function equivalentProperties(property: string) {
  const match = /^(padding|margin)-(top|bottom|left|right)$/.exec(property) ?? /^()(top|bottom|left|right)$/.exec(property);
  if (!match) return [property];
  return [property, match[1] ? `${match[1]}-${logical[match[2]]}` : `inset-${logical[match[2]]}`];
}
