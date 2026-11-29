import { Fragment, memo, startTransition, useActionState, useOptimistic, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Selector } from '@astryxdesign/core/Selector';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { sectioningTags, textTags } from '@srivarsank/core';
import { Frame, Link, MousePointer2, Unlink } from 'lucide-react';
import type { EditorSession } from './session.js';
import type { EditorSnapshot } from './editor-model.js';
import { BatchInspector } from './inspector-batch.js';
import { MetricRow, StyleInput, StyleSelect, useStyleAction, ValueRow, type FieldContext } from './inspector-fields.js';
import { FlexLayoutControls } from './inspector-layout.js';
import { inspectorSelectionKey, useInspectorSource, type StyleScope } from './inspector-source.js';
import { proportionalSize, sizeMode, sizeRatio, sizeStyles, type SizeAxis, type SizeMode } from './sizing.js';

type Snapshot = EditorSnapshot;

const paddingFields = [['paddingTop', 'Top padding', 'T'], ['paddingRight', 'Right padding', 'R'],
  ['paddingBottom', 'Bottom padding', 'B'], ['paddingLeft', 'Left padding', 'L']] as const;
const marginFields = [['marginTop', 'Top margin', 'T'], ['marginRight', 'Right margin', 'R'],
  ['marginBottom', 'Bottom margin', 'B'], ['marginLeft', 'Left margin', 'L']] as const;
const gapFields = [['rowGap', 'Row gap', '↕'], ['columnGap', 'Column gap', '↔']] as const;
const insetFields = [['left', 'X (left inset)', 'X'], ['top', 'Y (top inset)', 'Y'],
  ['right', 'Right inset', 'R'], ['bottom', 'Bottom inset', 'B']] as const;
const cornerFields = [
  ['borderTopLeftRadius', 'Top left radius', 'TL'], ['borderTopRightRadius', 'Top right radius', 'TR'],
  ['borderBottomLeftRadius', 'Bottom left radius', 'BL'], ['borderBottomRightRadius', 'Bottom right radius', 'BR'],
] as const;
const minSizeFields = [['minWidth', 'Minimum width', 'W'], ['minHeight', 'Minimum height', 'H']] as const;
const maxSizeFields = [['maxWidth', 'Maximum width', 'W'], ['maxHeight', 'Maximum height', 'H']] as const;

const displayOptions = [
  { value: 'block', label: 'Block' }, { value: 'inline', label: 'Inline' },
  { value: 'inline-block', label: 'Inline block' }, { value: 'flex', label: 'Flex' },
  { value: 'inline-flex', label: 'Inline flex' }, { value: 'grid', label: 'Grid' },
  { value: 'inline-grid', label: 'Inline grid' },
];
const alignOptions = [
  { value: 'normal', label: 'Auto' }, { value: 'start', label: 'Start' },
  { value: 'center', label: 'Center' }, { value: 'end', label: 'End' },
  { value: 'stretch', label: 'Stretch' }, { value: 'baseline', label: 'Baseline' },
];
const distributionOptions = [
  ...alignOptions.slice(0, 5),
  { value: 'space-between', label: 'Space between' }, { value: 'space-around', label: 'Space around' },
  { value: 'space-evenly', label: 'Space evenly' },
];
const alignSelfOptions = [{ value: 'auto', label: 'Use parent' }, ...alignOptions.slice(1)];
const gridFlowOptions = [
  { value: 'row', label: 'Rows' }, { value: 'column', label: 'Columns' },
  { value: 'dense', label: 'Rows, dense' }, { value: 'column dense', label: 'Columns, dense' },
];
const positionOptions = [
  { value: 'static', label: 'In flow' }, { value: 'relative', label: 'Relative' },
  { value: 'absolute', label: 'Absolute' }, { value: 'fixed', label: 'Fixed' }, { value: 'sticky', label: 'Sticky' },
];
const overflowOptions = [
  { value: 'visible', label: 'Visible' }, { value: 'clip', label: 'Clip content' },
  { value: 'hidden', label: 'Hidden' }, { value: 'auto', label: 'Scroll if needed' },
  { value: 'scroll', label: 'Scroll' },
];
const fontWeights = [
  'Thin', 'Extra light', 'Light', 'Regular', 'Medium', 'Semibold', 'Bold', 'Extra bold', 'Black',
].map((label, index) => ({ value: String((index + 1) * 100), label }));
const textAlignment = [
  { value: 'start', label: 'Start' }, { value: 'left', label: 'Left' }, { value: 'center', label: 'Center' },
  { value: 'right', label: 'Right' }, { value: 'end', label: 'End' }, { value: 'justify', label: 'Justified' },
];
const fontStyles = [
  { value: 'normal', label: 'Normal' }, { value: 'italic', label: 'Italic' }, { value: 'oblique', label: 'Oblique' },
];
const decorations = [
  { value: 'none', label: 'None' }, { value: 'underline', label: 'Underline' },
  { value: 'line-through', label: 'Strikethrough' }, { value: 'overline', label: 'Overline' },
];
const borderStyles = [
  { value: 'none', label: 'None' }, { value: 'solid', label: 'Solid' }, { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' }, { value: 'double', label: 'Double' },
];
const shadowOptions = [
  { label: 'None', value: 'none' },
  { label: 'Subtle', value: '0 2px 6px rgb(0 0 0 / 12%)' },
  { label: 'Raised', value: '0 8px 24px rgb(0 0 0 / 18%)' },
  { label: 'Inset', value: 'inset 0 1px 4px rgb(0 0 0 / 18%)' },
];
const gradientKinds = [{ value: 'linear', label: 'Linear' }, { value: 'radial', label: 'Radial' }];

const sizeOptions = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'hug', label: 'Hug' },
  { value: 'fill', label: 'Fill' },
];
const sizeOptionsWithSource = [...sizeOptions, { value: 'source', label: 'CSS', disabled: true }];

function SizeControls(context: FieldContext) {
  const { selection, styleAccess, disabled } = context;
  const [lockedRatio, setLockedRatio] = useState<number | null>(null);
  const sizing = { ...selection.sizing };
  for (const property of ['width', 'height', 'flexGrow', 'flexBasis'] as const) {
    sizing[property] = styleAccess?.read(property) ?? sizing[property];
  }
  const fixed = sizeMode(sizing, 'width') === 'fixed' && sizeMode(sizing, 'height') === 'fixed';
  const availableRatio = sizeRatio(selection.rect);
  const reason = !fixed ? 'Width and height must both be Fixed.' :
    lockedRatio === null && availableRatio === null ? 'The layer must have a rendered width and height.' : '';
  const ratio = fixed ? lockedRatio : null;
  const LockIcon = ratio === null ? Unlink : Link;

  return (
    <div className="inspector-size-controls">
      {(['width', 'height'] as const).map(axis => {
        const label = axis === 'width' ? 'Width' : 'Height';
        const stylesForValue = ratio === null ? undefined : (value: string) => proportionalSize(axis, value, ratio);
        return <ModeSizeRow key={axis} {...context} axis={axis} label={label} sizing={sizing}
          stylesForValue={stylesForValue} onModeSaved={() => setLockedRatio(null)} />;
      })}
      <div className="inspector-size-lock" title={reason ? 'Constrain proportions · ' + reason : 'Constrain proportions'}>
        <button type="button" className="inspector-layout-button" aria-label="Constrain proportions"
          aria-pressed={ratio !== null} aria-description={reason || undefined} disabled={disabled || !!reason}
          title={reason || 'Constrain proportions'} onClick={() => setLockedRatio(ratio === null ? availableRatio : null)}>
          <LockIcon size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

const tagOptions = [...sectioningTags, ...textTags].map(tag => ({ value: tag, label: tag }));

/** The element's HTML tag. Layout and text elements can switch to another tag their content allows. */
function TagRow({ editor, selection, disabled }: FieldContext) {
  const [error, apply, pending] = useActionState(async (_: string | null, tag: string) => {
    try {
      await editor.writeTag(selection, tag);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not change the tag.';
    }
  }, null);
  if (!/\.[jt]sx?:\d+:\d+(?::[a-f0-9]+)?$/i.test(selection.source)
    || !tagOptions.some(option => option.value === selection.tag)) return null;
  return (
    <div className="inspector-row">
      <span>Tag</span>
      <div>
        <Selector label="HTML tag" isLabelHidden size="sm" width="100%" options={tagOptions} value={selection.tag}
          isDisabled={disabled || pending} isLoading={pending}
          onChange={next => { if (next && next !== selection.tag) startTransition(() => apply(next)); }} />
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  );
}

function ModeSizeRow({ axis, label, sizing, stylesForValue, onModeSaved, ...context }: FieldContext & {
  axis: SizeAxis; label: string; stylesForValue?(value: string): Record<SizeAxis, string>; onModeSaved(): void;
  sizing: FieldContext['selection']['sizing'];
}) {
  const { selection, disabled } = context;
  const mode = sizeMode(sizing, axis);
  const { error, pending, reason, saveStyles } = useStyleAction({ ...context, property: axis, label });
  function changeMode(next: SizeMode) {
    const computed = selection.styles[axis];
    const fixed = computed?.endsWith('px') ? computed : Math.max(0, Math.round(selection.size[axis])) + 'px';
    saveStyles(() => sizeStyles(sizing, axis, next, fixed, selection.styles.display), () => {
      if (next !== 'fixed') onModeSaved();
    });
  }
  return (
    <div className="inspector-row" title={reason}>
      <span>{label}</span>
      <div>
        <div className="sizing-fields">
          <Selector label={label + ' mode'} isLabelHidden size="sm" width="100%"
            options={mode === 'source' ? sizeOptionsWithSource : sizeOptions}
            value={mode} isDisabled={disabled || pending || !!reason} isLoading={pending}
            onChange={next => {
              if (next === 'fixed' || next === 'hug' || next === 'fill') changeMode(next);
            }} />
          <StyleInput {...context} property={axis} label={label} stylesForValue={stylesForValue}
            disabled={disabled || pending || mode === 'hug' || mode === 'fill'} />
        </div>
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  );
}

function TextRow({ editor, selection, disabled }: FieldContext) {
  const [value, showPendingText] = useOptimistic(selection.text ?? '');
  const [draft, setDraft] = useState<string | null>(null);
  const [error, apply, pending] = useActionState(async (_: string | null, next: string) => {
    try {
      showPendingText(next);
      await editor.writeText(selection, next, undefined, true);
      setDraft(null);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not save this text.';
    }
  }, null);
  const dirty = draft !== null && draft !== value;
  function commit() {
    if (draft !== null && dirty && !disabled && !pending) startTransition(() => apply(draft));
  }
  return (
    <div className="inspector-text">
      <TextArea label="Text content" value={draft ?? value} onChange={setDraft} rows={2} size="sm" width="100%"
        isLoading={pending} isDisabled={disabled || pending} onKeyDown={event => {
          if (event.key === 'Escape') setDraft(null);
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            commit();
          }
        }} />
      {dirty && <Button label="Apply text" size="sm" variant="ghost" isDisabled={disabled || pending} onClick={commit} />}
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  );
}

function GradientBuilder(context: FieldContext) {
  const { value, error, pending, reason, save } = useStyleAction({ ...context, property: 'backgroundImage', label: 'Gradient' });
  const [kind, setKind] = useState('linear');
  const [angle, setAngle] = useState('135');
  const [start, setStart] = useState('#5d7df6');
  const [end, setEnd] = useState('#b5c6ff');
  const gradient = kind === 'radial' ? `radial-gradient(circle, ${start}, ${end})`
    : `linear-gradient(${angle}deg, ${start}, ${end})`;
  const valid = CSS.supports('background-image', gradient);
  const disabled = context.disabled || pending || !!reason;
  return (
    <details className="inspector-details" title={reason}>
      <summary>Build gradient</summary>
      <div className="inspector-details-content">
        <div className="inspector-gradient" style={{ backgroundImage: valid ? gradient : undefined }} aria-hidden="true" />
        <div className="inspector-row">
          <span>Type</span>
          <Selector label="Gradient type" isLabelHidden size="sm" width="100%" options={gradientKinds}
            value={kind} isDisabled={disabled} onChange={next => { if (next) setKind(next); }} />
        </div>
        {kind === 'linear' && <div className="inspector-row">
          <span>Angle °</span>
          <TextInput label="Gradient angle" isLabelHidden size="sm" width="100%" inputMode="decimal"
            value={angle} isDisabled={disabled} onChange={setAngle} />
        </div>}
        <div className="inspector-row">
          <span>Stops</span>
          <div className="inspector-gradient-stops">
            <input type="color" className="inspector-swatch" aria-label="Gradient start color"
              value={start} disabled={disabled} onChange={event => setStart(event.currentTarget.value)} />
            <input type="color" className="inspector-swatch" aria-label="Gradient end color"
              value={end} disabled={disabled} onChange={event => setEnd(event.currentTarget.value)} />
          </div>
        </div>
        <div className="inspector-actions">
          <Button label="Apply gradient" size="sm" variant="ghost" isDisabled={disabled || !valid}
            onClick={() => save(() => gradient)} />
          {value && value !== 'none' && <Button label="Clear image" size="sm" variant="ghost" isDisabled={disabled}
            onClick={() => save(() => 'none')} />}
        </div>
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </details>
  );
}

function ShadowBuilder(context: FieldContext) {
  const { pending, error, reason, save } = useStyleAction({ ...context, property: 'boxShadow', label: 'Box shadow' });
  const [dimensions, setDimensions] = useState(['0', '4', '12', '0']);
  const [color, setColor] = useState('#000000');
  const [alpha, setAlpha] = useState(18);
  const shadow = `${dimensions.map(value => value.trim() + 'px').join(' ')} ${color}${Math.round(alpha * 255 / 100).toString(16).padStart(2, '0')}`;
  const valid = dimensions.every(value => value.trim() !== '') && CSS.supports('box-shadow', shadow);
  const disabled = context.disabled || pending || !!reason;

  return (
    <details className="inspector-details" title={reason}>
      <summary>Build shadow</summary>
      <div className="inspector-details-content">
        {['Shadow X', 'Shadow Y', 'Blur', 'Spread'].map((label, index) => (
          <div className="inspector-row" key={label}>
            <span>{label} <small>px</small></span>
            <TextInput label={label} isLabelHidden size="sm" width="100%" inputMode="decimal"
              value={dimensions[index]} isDisabled={disabled}
              onChange={value => setDimensions(previous => previous.map((size, i) => i === index ? value : size))} />
          </div>
        ))}
        <div className="inspector-row">
          <span>Color</span>
          <div className="inspector-gradient-stops">
            <input type="color" className="inspector-swatch" aria-label="Shadow color"
              value={color} disabled={disabled} onChange={event => setColor(event.currentTarget.value)} />
            <input type="range" aria-label="Shadow alpha" min={0} max={100} value={alpha} disabled={disabled}
              onChange={event => setAlpha(event.currentTarget.valueAsNumber)} />
            <span aria-hidden="true">{alpha}%</span>
          </div>
        </div>
        <Button label="Apply shadow" size="sm" variant="ghost" isDisabled={disabled || !valid}
          onClick={() => save(() => shadow)} />
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </details>
  );
}

export function SaveHint({ snapshot }: { snapshot: Snapshot }) {
  return snapshot.sourceReady
    ? <span className="save-hint"><kbd>Enter</kbd> to {snapshot.stagedMode ? 'stage' : 'save'}</span>
    : null;
}

type InspectorProps = { editor: EditorSession; snapshot: Snapshot; styleScope: StyleScope; hasHeader?: boolean };

// Hover and preview scrolling change the snapshot many times a second, but the
// inspector never reads them. Skip those renders of the whole property form.
const ignoredSnapshotKeys = new Set<keyof Snapshot>(['hovered', 'previewScroll', 'previewScrolling']);
function sameInspectorProps(previous: InspectorProps, next: InspectorProps) {
  if (previous.editor !== next.editor || previous.hasHeader !== next.hasHeader || previous.styleScope !== next.styleScope) return false;
  return (Object.keys(next.snapshot) as (keyof Snapshot)[])
    .every(key => ignoredSnapshotKeys.has(key) || Object.is(previous.snapshot[key], next.snapshot[key]));
}

export const Inspector = memo(InspectorView, sameInspectorProps);

function InspectorView({ editor, snapshot, styleScope, hasHeader = true }: InspectorProps) {
  const { selection } = snapshot;
  const baseDisabled = snapshot.connection !== 'ready' || snapshot.saving || snapshot.interacting;
  const disabled = baseDisabled || !snapshot.sourceReady;
  const { styleAccess, sourceControl, sourcePending, sourceKey, textEditable } = useInspectorSource(
    editor, snapshot.selectedIds.length < 2 ? selection : null, snapshot.sourceReady, disabled, snapshot.stagedMode, styleScope,
  );
  const context = selection && { editor, selection, disabled: disabled || sourcePending, styleAccess };
  const display = styleAccess?.read('display') || selection?.styles.display;
  const position = styleAccess?.read('position') || selection?.styles.position;
  const isFlex = !!display?.includes('flex');
  const isGrid = !!display?.includes('grid');
  return (
    <>
      {hasHeader && <div className="panel-header">
        <h2>Properties</h2>
        <SaveHint snapshot={snapshot} />
      </div>}
      {snapshot.selectedIds.length > 1 ? (
        selection ? <BatchInspector key={snapshot.selectedIds.slice().sort().join(',')} editor={editor} selection={selection} ids={snapshot.selectedIds} disabled={baseDisabled} />
          : <div className="inspector-empty">
          <Icon icon={Frame} size="md" />
          <p>{snapshot.selectedIds.length} layers selected</p>
        </div>
      ) : !selection || !context ? (
        <div className="inspector-empty">
          <Icon icon={MousePointer2} size="md" />
          <p>Select a layer to inspect its layout.</p>
        </div>
      ) : (
        <div className="inspector-scroll" key={inspectorSelectionKey(selection)}>
          <section className="selection-summary" aria-label="Selected layer">
            <div className="selection-heading">
              <Icon icon={Frame} size="sm" />
              <strong>{selection.text || selection.tag}</strong>
            </div>
            <span className="selection-source" title={selection.source}>{selection.source.split('/').pop()?.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1')}</span>
            <TagRow {...context} disabled={context.disabled || snapshot.hasDraft || Boolean(snapshot.insertTool)
              || selection.sharedInstances !== 1} />
            {selection.sharedInstances > 1 && (
              <p className="panel-message">{selection.sharedInstances} layers share this source. {(styleScope.preferred === 'auto' || styleScope.preferred === 'tailwind') && styleScope.componentOptions.length ? 'Choose a Scope for Tailwind edits.' : snapshot.stagedMode ? 'Use Instant to edit them together.' : 'Changes apply to all of them.'}</p>
            )}
            {snapshot.error && <p role="alert" className="field-error">{snapshot.error}</p>}
            {!snapshot.sourceReady && !snapshot.error && (
              <p className="panel-message">{selection.source.startsWith('__glide_cst_')
                ? 'No editable source mapping' : 'Loading source mapping…'}</p>
            )}
          </section>
          {sourceControl}
          <Fragment key={sourceKey}>
            <section className="inspector-section">
              <div className="inspector-section-heading">
                <h3>Layout</h3>
                {snapshot.removableAutoLayout && <Button label="Remove auto layout" size="sm" variant="ghost"
                  isDisabled={context.disabled || snapshot.hasDraft || !!styleAccess?.scoped}
                  onClick={() => void editor.removeAutoLayout()} />}
              </div>
              <StyleSelect {...context} property="display" label="Display" options={displayOptions} />
              {isFlex && <FlexLayoutControls {...context} />}
              {isGrid && <>
                <ValueRow {...context} property="gridTemplateColumns" label="Columns" format="grid" placeholder="3 or 1fr 2fr" />
                <ValueRow {...context} property="gridTemplateRows" label="Rows" format="grid" placeholder="2 or auto 1fr" />
                <StyleSelect {...context} property="gridAutoFlow" label="Grid flow" options={gridFlowOptions} />
              </>}
              {(isFlex || isGrid) && <>
                <StyleSelect {...context} property="justifyContent" label="Distribute" options={distributionOptions} />
                {isGrid && <StyleSelect {...context} property="alignItems" label="Align items" options={alignOptions} />}
                <MetricRow label="Gap" fields={gapFields} context={context} />
              </>}
              <SizeControls {...context} />
              <details className="inspector-details">
                <summary>Size limits and overflow</summary>
                <div className="inspector-details-content">
                  <MetricRow label="Min size" fields={minSizeFields} context={context} />
                  <MetricRow label="Max size" fields={maxSizeFields} context={context} />
                  <StyleSelect {...context} property="overflow" label="Overflow" options={overflowOptions} />
                </div>
              </details>
            </section>
            <section className="inspector-section">
              <h3>Position</h3>
              <StyleSelect {...context} property="position" label="Placement" options={positionOptions} />
              {position && position !== 'static' &&
                <MetricRow label="Insets" fields={insetFields} context={context} />}
              {selection.sizing.mainAxis &&
                <StyleSelect {...context} property="alignSelf" label="Align self" options={alignSelfOptions} />}
            </section>
            <section className="inspector-section">
              <h3>Spacing</h3>
              <MetricRow label="Padding" fields={paddingFields} context={context} />
              <MetricRow label="Margin" fields={marginFields} context={context} />
            </section>
            <section className="inspector-section">
              <h3>Typography</h3>
              {textEditable && selection.textEditable && <TextRow {...context} disabled={context.disabled || !!styleAccess?.scoped || (snapshot.stagedMode && selection.sharedInstances !== 1)} />}
              <ValueRow {...context} property="fontFamily" label="Font family" format="css" />
              <ValueRow {...context} property="fontSize" label="Font size" />
              <StyleSelect {...context} property="fontWeight" label="Weight" options={fontWeights} />
              <ValueRow {...context} property="lineHeight" label="Line height" format="css" />
              <ValueRow {...context} property="letterSpacing" label="Letter spacing" />
              <StyleSelect {...context} property="fontStyle" label="Font style" options={fontStyles} />
              <StyleSelect {...context} property="textDecorationLine" label="Decoration" options={decorations} />
              <StyleSelect {...context} property="textAlign" label="Text align" options={textAlignment} />
              <ValueRow {...context} property="color" label="Text color" format="color" />
            </section>
            <section className="inspector-section">
              <h3>Appearance</h3>
              <ValueRow {...context} property="backgroundColor" label="Fill" format="color" />
              <ValueRow {...context} property="backgroundImage" label="Image" format="css" />
              <GradientBuilder {...context} />
              <ValueRow {...context} property="borderRadius" label="Corners" />
              <details className="inspector-details">
                <summary>Individual corners</summary>
                <div className="inspector-details-content">
                  <MetricRow label="Radius" fields={cornerFields} context={context} />
                </div>
              </details>
              <ValueRow {...context} property="opacity" label="Opacity" format="percent" suffix="%" />
            </section>
            <section className="inspector-section">
              <h3>Stroke</h3>
              <StyleSelect {...context} property="borderStyle" label="Border style" options={borderStyles} />
              <ValueRow {...context} property="borderWidth" label="Border width" />
              <ValueRow {...context} property="borderColor" label="Border color" format="color" />
            </section>
            <section className="inspector-section">
              <h3>Effects</h3>
              <StyleSelect {...context} property="boxShadow" label="Shadow preset" options={shadowOptions} placeholder="Choose…" />
              <ValueRow {...context} property="boxShadow" label="Box shadow" format="css"
                placeholder="0 4px 12px rgb(0 0 0 / 15%)" />
              <ShadowBuilder {...context} />
            </section>
          </Fragment>
        </div>
      )}
    </>
  );
}
