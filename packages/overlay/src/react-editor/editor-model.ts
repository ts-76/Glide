import type { ComponentOwner, InspectorRule, PreviewSizing } from '@srivarsank/core';
import type { SizeAxis } from './sizing.js';

/** Editor state and layer types shared by the session and the panels, with pure helpers over them. */

export type StyleProperty = 'width' | 'height' | 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft'
  | 'marginTop' | 'marginRight' | 'marginBottom' | 'marginLeft'
  | 'display' | 'flexDirection' | 'flexWrap' | 'justifyContent' | 'alignItems' | 'rowGap' | 'columnGap'
  | 'flexGrow' | 'flexShrink' | 'flexBasis'
  | 'gridTemplateColumns' | 'gridTemplateRows' | 'gridAutoFlow' | 'minWidth' | 'maxWidth' | 'minHeight' | 'maxHeight'
  | 'alignSelf' | 'overflow' | 'borderColor' | 'borderWidth' | 'borderStyle'
  | 'borderTopLeftRadius' | 'borderTopRightRadius' | 'borderBottomRightRadius' | 'borderBottomLeftRadius'
  | 'boxShadow' | 'backgroundImage' | 'fontFamily' | 'letterSpacing' | 'fontStyle' | 'textDecorationLine'
  | 'translate' | 'position' | 'top' | 'right' | 'bottom' | 'left' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'textAlign' | 'color' | 'backgroundColor' | 'borderRadius' | 'opacity';

export interface Layer {
  id: string;
  instanceId: string;
  name: string;
  text?: string;
  className?: string;
  autoLayout?: boolean;
  children: Layer[];
}

export interface Selection {
  instanceId: string;
  source: string;
  previewSource: string;
  owners?: ComponentOwner[];
  styles: Partial<Record<StyleProperty, string>>;
  inlineStyle?: string;
  sizing: PreviewSizing;
  size: Record<SizeAxis, number>;
  rect: { x: number; y: number; width: number; height: number } | null;
  tag: string;
  text?: string;
  textEditable: boolean;
  sharedInstances: number;
}

export interface EditorSnapshot {
  insertTool: InsertTool | null;
  contextMenu: { x: number; y: number; instanceId?: string } | null;
  connection: 'connecting' | 'ready' | 'disconnected';
  layers: Layer[];
  selection: Selection | null;
  selectedIds: string[];
  selectedStyles: Record<string, Selection['styles'] & Pick<Selection, 'inlineStyle'>>;
  hovered: string | null;
  previewReady: boolean;
  previewPath: string;
  previewScroll: { x: number; y: number };
  /** The page is scrolling; it outlines the selection itself until it settles. */
  previewScrolling: boolean;
  styleRulesRevision: number;
  title: string;
  interacting: boolean;
  sourceReady: boolean;
  removableAutoLayout: boolean;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  stagedMode: boolean;
  hasDraft: boolean;
  error: string | null;
  actionError: string | null;
}

export const structureActions = ['delete', 'duplicate', 'group', 'ungroup', 'copy', 'paste'] as const;
export const insertTools = ['frame', 'rectangle', 'text'] as const;
export type StructureAction = typeof structureActions[number];
export type InsertTool = typeof insertTools[number];

export function canInsert(snapshot: EditorSnapshot) {
  return snapshot.previewReady && snapshot.connection === 'ready' && !snapshot.saving && !snapshot.interacting && !snapshot.hasDraft;
}

export interface InspectorSource {
  file: string;
  digest: string;
  declarations: Record<string, string>;
  important?: string[];
  readOnly?: Record<string, string>;
  textEditable?: boolean;
  staticClasses?: string[];
  classNames?: string[];
  ruleOffset?: number;
  insertionOffsets?: { base: number; media: { condition: string; offset: number }[] };
}

export interface CssDestination {
  rule: InspectorRule;
  source: InspectorSource;
}

export type InlineMigrationDestination = { kind: 'existing'; rule: InspectorRule }
  | { kind: 'new'; file: string; selector?: string };

export type LayerDropPosition = 'before' | 'after' | 'inside';

export interface LayerMove {
  id: string;
  source: string;
  layers: Layer[];
  revision: Promise<string | undefined>;
}

export function canEditCanvasSelection(snapshot: EditorSnapshot, target: Selection | null): target is Selection {
  return !!target && snapshot.previewReady && snapshot.connection === 'ready'
    && snapshot.sourceReady && !snapshot.saving && !snapshot.interacting
    && snapshot.selectedIds.length === 1 && snapshot.selection?.sharedInstances === 1
    && snapshot.selection.instanceId === target.instanceId && snapshot.selection.source === target.source;
}

export function layerPath(layers: Layer[], id: string): Layer[] | null {
  for (const layer of layers) {
    if (layer.instanceId === id) return [layer];
    const branch = layerPath(layer.children, id);
    if (branch) return [layer, ...branch];
  }
  return null;
}

/** The tag tree of a layer list: changes when a structural edit has rendered. */
export function layerShape(layers: Layer[]): string {
  return layers.map(layer => layer.name + '(' + layerShape(layer.children) + ')').join(',');
}
