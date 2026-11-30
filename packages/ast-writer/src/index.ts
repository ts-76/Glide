/**
 * @srivarsank/ast-writer — AST-based source file manipulation.
 */

export { findJSXElementAt, updateClassName, updateJSXText, updateClassString, updateJSXStyleProp, computeNodeHash } from './writer.js';
export { findInlineStyleLocations, inspectInlineStyles, inspectJsxClasses, transformJSXBatch } from './writer.js';
export { listWorkspaceObjects } from './workspace.js';
export { layoutStyles } from './layout.js';
export type { WorkspaceObject, WorkspacePreview } from './workspace.js';
export { inspectJSXProps } from './props.js';
export type { JSXMutation } from './writer.js';
export type { StructuralChange } from './structure.js';
export type { VariantOption } from './class-expression.js';
export { parseJSXElements } from './reorder.js';
export type { JSXElementRecord } from './reorder.js';

export { cssModuleSources, type CssModuleSource } from './css-modules.js';
export { stylexSources, stylexPropertyValues, mutateStylex, updateStylexSource } from './stylex.js';
export type { StylexRef, StylexValue, StylexPropertyValue, StylexCondition } from './stylex.js';
export { tailwindClassProperties, type TailwindClassProperty } from './writer.js';
export { activeVariants, forwardsClassName, inspectUsage } from './edit-scope.js';
