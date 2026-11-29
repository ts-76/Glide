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
  rules: { media: string | null }[];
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
  stylex: StylexStyleSource[];
  cssModules: CssModuleSource[];
}

/**
 * Socket request: `{ type: 'inspect-style-sources', requestId, file, line, column, expectedDigest }`.
 * Reply: `{ type: 'style-sources', requestId, success: true, sources: StyleSources }`
 *     or `{ type: 'style-sources', requestId, success: false, error }`.
 *
 * Edit for StyleX, sent as an ordinary edit change on the element's location:
 * `{ type: 'stylex', variable, key, styles: Record<string, string | null>, condition?: { pseudo?, media? } }`.
 * The writer resolves the reference again from the current source and refuses one that is not editable.
 */
export interface StylexChange {
  type: 'stylex';
  variable: string;
  key: string;
  styles: Record<string, string | null>;
  condition?: { pseudo?: string; media?: string };
}
