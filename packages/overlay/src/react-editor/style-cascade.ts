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
