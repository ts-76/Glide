/**
 * Where an element's styles are authored, as the server reports them to the editor.
 * Shared contract between `inspect-style-sources` (server) and the React editor.
 */

/** Tailwind variants the editor can target besides breakpoints. */
export const styleStates = ['hover', 'focus', 'focus-visible', 'active', 'disabled'] as const;
export type StyleState = typeof styleStates[number];

export interface TailwindClassSource {
  /** A Properties field (StyleProperty) the class sets. */
  property: string;
  className: string;
  /** Breakpoint and state prefixes, e.g. ['md', 'hover']. */
  variants: string[];
  origin: 'literal' | 'expression' | 'cva-base' | 'cva-variant' | 'conditional';
}

export interface StylexValueSource {
  property: string;
  value?: string | number | { token: string };
  conditions: Record<string, string | number | { token: string }>;
}

export interface StylexStyleSource {
  /** The `stylex.create` binding and key, e.g. `styles.card`. */
  variable: string;
  key: string;
  /** Later arguments of stylex.props win. */
  order: number;
  conditional: boolean;
  editable: boolean;
  reason?: string;
  values: StylexValueSource[];
  /** The local key has a single verified reference. */
  dedicated?: boolean;
}

export interface CssModuleSource {
  /** Project-relative path of the module stylesheet (.module.css or .module.scss). */
  file: string;
  /** The local class name, e.g. `card`, addressed as selector `.card`. */
  local: string;
  selector: string;
  conditional: boolean;
  editable: boolean;
  reason?: string;
  /** Authored rules for this selector in the module source; media is null for the base rule. */
  rules: { media: string | null; selector?: string }[];
}

/** React owners reported by the preview, nearest authored usage first. */
export interface ComponentOwner {
  name: string;
  source: string;
  props: Record<string, string | number | boolean | null>;
  root: boolean;
}

export interface ActiveVariant {
  group: string;
  option: string;
  definition: string;
  shared: boolean;
}

export interface StyleScopeLocation {
  file: string;
  line: number;
  column: number;
  expectedDigest?: string;
}

export interface ComponentUsageSource extends StyleScopeLocation {
  name: string;
  reason?: string;
}

export interface ComponentEditScopes {
  component: string;
  usages: ComponentUsageSource[];
  variants: ActiveVariant[];
}

/** A stylesheet the inspected file imports, in import order. */
export interface StylesheetCandidate {
  /** Project-relative path. */
  file: string;
  /** A CSS Module (.module.css or .module.scss) bound to `binding`, e.g. `styles`. */
  module: boolean;
  binding?: string;
  /** The stylesheet cannot take a new authored rule (a Tailwind entry, .sass, generated, outside the project). */
  reason?: string;
}

/** A class Glide may add when no authored rule can take a value. */
export interface SuggestedClass {
  /** Global class name, e.g. `app-section`, unused by the element's file and the candidate stylesheets. */
  className: string;
  /** CSS Module key, e.g. `section`, unused in each module candidate. */
  moduleKey: string;
  /** Later available names in suffix order, for allocating against an unsaved draft. */
  classAlternatives?: string[];
  moduleAlternatives?: string[];
}

export interface StyleSources {
  /** Content digest of the JSX file the sources were read from. */
  digest: string;
  tailwind: {
    /** The project uses Tailwind (a config or an `@import "tailwindcss"` entry was found). */
    available: boolean;
    version: number | null;
    /** Theme breakpoints in ascending order, with their min-width in px. */
    breakpoints: { name: string; minWidth: number }[];
    classes: TailwindClassSource[];
  };
  editScopes?: ComponentEditScopes;
  stylex: StylexStyleSource[];
  cssModules: CssModuleSource[];
  /** Classes written as static strings in the element's className (not from expressions). */
  staticClasses: string[];
  /** Static classes with a single verified source occurrence. */
  dedicatedClasses?: string[];
  stylesheets: StylesheetCandidate[];
  suggestedClass: SuggestedClass;
}

/**
 * Socket request: `{ type: 'inspect-style-sources', requestId, file, line, column, expectedDigest }`.
 * Optional `owners` contains StyleScopeLocation plus name and primitive props for each React usage.
 * Usage locations are read against their known digest when available. The returned editable
 * usages include the inspected digest, required on the subsequent write.
 * Reply: `{ type: 'style-sources', requestId, success: true, sources: StyleSources }`
 *     or `{ type: 'style-sources', requestId, success: false, error }`.
 *
 * Edit for StyleX, sent as an ordinary edit change on the element's location:
 * `{ type: 'stylex', variable, key, styles: Record<string, string | null>, condition?: { pseudo?, media? } }`.
 * The writer resolves the reference again from the current source and refuses one that is not editable.
 *
 * Glide never writes a JSX or template style attribute. `style`, `layout` and `position` changes that would add or
 * change an inline declaration are refused with `INLINE_STYLE_DISABLED:`; `remove-style` stays available.
 *
 * Adding a CSS Module class to the element, sent on the element's location:
 * `{ type: 'append-module-class', value: { binding, key } }` — adds `binding.key` (or `binding['key']`) to className,
 * keeping the existing classes. The module rule itself is a `css-rule` change with `createBase: true`.
 * `css-rule` with `createBase: true` accepts a class or compound class selector, optionally with a StyleState in .css, .scss,
 * .module.css and .module.scss files. For other selectors, `baseOf` identifies
 * the authored state or media rule from which the base is derived. Use `createScoped: true`
 * with a class selector and media query to create a rule under @media. Existing rules, including rules under @media, accept
 * `moveToEnd: true` to preserve the declaration order of moved styles.
 *
 * Structural changes that author styles supply `styleTarget`. The stylesheet target adds a class
 * and its rule in the same transaction. Its path can be absolute or project-relative and must
 * resolve inside the writable project. The Tailwind target adds utilities to the element.
 */
export interface StylexChange {
  type: 'stylex';
  variable: string;
  key: string;
  styles: Record<string, string | null>;
  condition?: { pseudo?: string; media?: string };
}

export interface AppendModuleClassChange {
  type: 'append-module-class';
  value: { binding: string; key: string };
}

/** Where a structural edit puts the styles of the element it creates or changes. */
export type StructureStyleTarget =
  | { kind: 'tailwind' }
  | { kind: 'stylesheet'; file: string };

export const styleStatePattern = new RegExp(`(?<![\\\\:]):(${styleStates.join('|')})(?![\\w-])`, 'g');
export const baseStyleSelector = (selector: string) => selector.replace(styleStatePattern, '');

export const generatedStylesheetReason = 'INVALID_TARGET: Glide does not write generated stylesheets.';

const generatedStyleDirectories = new Set([
  'dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit', '.astro', '.vercel', '.vite', 'coverage',
]);

export function isGeneratedStylesheet(file: string): boolean {
  const parts = file.split(/[\\/]/);
  const name = parts.pop()?.split(/[?#]/, 1)[0] ?? '';
  const directories = parts.map(part => part.toLowerCase());
  if (directories.some(part => generatedStyleDirectories.has(part) || part.startsWith('.cache'))) return true;
  if (!directories.some(part => ['assets', 'static', 'chunks'].includes(part))) return false;
  // Bundlers use digits, mixed case, or uppercase hashes. Lowercase words
  // and lowercase hyphenated names alone are common authored stylesheet names.
  return [...name.matchAll(/(?<=[-.])(?=([A-Za-z0-9_-]{8,})\.[cC][sS][sS]$)/g)].some(([, hash]) =>
    /\d/.test(hash) || (/[A-Z]/.test(hash) && /[a-z]/.test(hash)) || /^[A-Z_-]{8,}$/.test(hash));
}
