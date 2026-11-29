/**
 * @srivarsank/core — Shared types, utilities, and framework detection.
 */

export * from './types.js';
export * from './mutation-scope.js';
export * from './tailwind-tokens.js';
export { loadTailwindTheme } from './tailwind-theme.js';
export { computeNodeHash, stampHTMLTemplate, formattingWhitespace } from './utils.js';
export { detectProjectMeta } from './detect.js';
export { buildComponentTree, getNestingPath } from './tree.js';
export { DEFAULT_CONFIG, resolveConfig } from './config.js';
export type { GlideConfig, GlideEditorTheme, GlideViewport, DeepPartial } from './config.js';
export { loadConfigFromDisk } from './config-loader.js';
export { buildRegistry, watchRegistry, collectSourceFiles } from './component-registry.js';
export type { ComponentRegistry, ComponentBucket, RegistryElement, RegistryOptions } from './component-registry.js';
export { camelToKebab, kebabToCamel, parseInlineStyle, mergeInlineStyle } from './style-utils.js';
export * from './staged-edits.js';

export { editorShortcut, isPreviewAutoLayoutWrapper, previewSizing, trustedWindowMessage, type EditorShortcut, type PreviewSizing } from './window-messages.js';
export { createFrameQueries } from './frame-queries.js';
export { createElementInstances } from './element-instances.js';

export { createWorkbenchDrag, type WorkbenchDrag } from './workbench-drag.js';
export { canvasLandings, canvasAbsoluteBasis, type CanvasBox, type CanvasLanding, type CanvasAbsoluteBasis, type CanvasPlacement } from './canvas-placement.js';

export { inspectorRules, type InspectorRule } from './inspector-rules.js';

export type { Annotation, AnnotationAnchor, AnnotationStatus, AnnotationBatch, AnnotationFileChange, AnnotationResult,
  AnnotationViewport, InlineStyleReference, InlineStyleFinding, InlineStyleScan } from './annotations.js';
export { getAnnotationPoint } from './annotation-anchor.js';
export * from './canvas-gestures.js';
export { buildBridgeScript } from './preview-bridge.js';
export { sectioningTags, textTags } from './html-tags.js';
export * from './style-sources.js';
