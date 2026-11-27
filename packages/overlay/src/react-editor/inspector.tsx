import { startTransition, useActionState, useOptimistic, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Frame, MousePointer2 } from 'lucide-react';
import type { EditorSession, Selection, StyleProperty } from './session.js';
import { sizeMode, type SizeAxis, type SizeMode } from './sizing.js';

type Snapshot = ReturnType<EditorSession['getSnapshot']>;
type FieldContext = { editor: EditorSession; selection: Selection; disabled: boolean };
type FieldProps = FieldContext & { property: StyleProperty; label: string };
type FieldFormat = 'length' | 'margin' | 'percent' | 'color';

const paddingFields = [['paddingTop', 'Top padding', 'T'], ['paddingRight', 'Right padding', 'R'],
  ['paddingBottom', 'Bottom padding', 'B'], ['paddingLeft', 'Left padding', 'L']] as const;
const marginFields = [['marginTop', 'Top margin', 'T'], ['marginRight', 'Right margin', 'R'],
  ['marginBottom', 'Bottom margin', 'B'], ['marginLeft', 'Left margin', 'L']] as const;
const gapFields = [['rowGap', 'Row gap', '↕'], ['columnGap', 'Column gap', '↔']] as const;

const displayOptions = [
  { value: 'block', label: 'Block' }, { value: 'inline', label: 'Inline' },
  { value: 'inline-block', label: 'Inline block' }, { value: 'flex', label: 'Flex' },
  { value: 'inline-flex', label: 'Inline flex' }, { value: 'grid', label: 'Grid' },
  { value: 'inline-grid', label: 'Inline grid' },
];
const directionOptions = [
  { value: 'row', label: 'Horizontal' }, { value: 'column', label: 'Vertical' },
  { value: 'row-reverse', label: 'Horizontal reverse' }, { value: 'column-reverse', label: 'Vertical reverse' },
];
const wrapOptions = [
  { value: 'nowrap', label: 'No wrap' }, { value: 'wrap', label: 'Wrap' },
  { value: 'wrap-reverse', label: 'Wrap reverse' },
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
const fontWeights = [
  'Thin', 'Extra light', 'Light', 'Regular', 'Medium', 'Semibold', 'Bold', 'Extra bold', 'Black',
].map((label, index) => ({ value: String((index + 1) * 100), label }));
const textAlignment = [
  { value: 'start', label: 'Start' }, { value: 'left', label: 'Left' }, { value: 'center', label: 'Center' },
  { value: 'right', label: 'Right' }, { value: 'end', label: 'End' }, { value: 'justify', label: 'Justified' },
];

function useStyleAction({ editor, selection, property }: FieldProps) {
  const [value, showPendingValue] = useOptimistic(selection.styles[property] ?? '');
  const [error, action, pending] = useActionState(async (_: string | null, resolveValue: () => string) => {
    try {
      const cssValue = resolveValue();
      showPendingValue(cssValue);
      await editor.write(selection, property, cssValue);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not save this value.';
    }
  }, null);
  return { value, error, pending, save: (resolveValue: () => string) => startTransition(() => action(resolveValue)) };
}

function inputValue(value: string, format: FieldFormat) {
  if (format === 'color') return value;
  if (format === 'percent') return value && String(Math.round(Number(value) * 10000) / 100);
  return value.endsWith('px') ? value.slice(0, -2) : '';
}

function cssValue(draft: string, format: FieldFormat) {
  const value = draft.trim();
  if (format === 'color') return value;
  if (!value) throw new Error(format === 'percent' ? 'Enter a percentage.' : 'Enter a pixel value.');
  const number = Number(value);
  if (format === 'percent') {
    if (!Number.isFinite(number) || number < 0 || number > 100) throw new Error('Enter a percentage from 0 to 100.');
    return String(number / 100);
  }
  if (!Number.isFinite(number) || (format !== 'margin' && number < 0)) {
    throw new Error(format === 'margin' ? 'Enter a pixel value.' : 'Enter a non-negative pixel value.');
  }
  return number + 'px';
}

function StyleInput({ axis, format = 'length', ...props }: FieldProps & { axis?: string; format?: FieldFormat }) {
  const { value, pending, error, save } = useStyleAction(props);
  const [draft, setDraft] = useState<string | null>(null);
  const observed = inputValue(value, format);
  const visual = draft ?? observed;

  function commit() {
    if (draft === null || pending || props.disabled || draft.trim() === observed) return;
    save(() => cssValue(draft, format));
    setDraft(null);
  }

  return (
    <div className="metric-field">
      <div className="metric-control" data-prefixed={!!axis || format === 'color'}>
        {axis && <span className="metric-axis" aria-hidden="true">{axis}</span>}
        {format === 'color' && <span className="color-swatch" aria-hidden="true"
          style={{ backgroundColor: CSS.supports('color', visual) ? visual : value }} />}
        <TextInput label={props.label} isLabelHidden size="sm" width="100%"
          inputMode={format === 'color' ? 'text' : 'decimal'} value={visual}
          placeholder={value === 'normal' ? 'Auto' : value}
          onChange={setDraft} onEnter={commit} isDisabled={props.disabled || pending}
          isLoading={pending} onKeyDown={event => {
            if (event.key === 'Escape') setDraft(null);
          }} />
      </div>
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  );
}

function StyleSelect({ options, ...props }: FieldProps & { options: { value: string; label: string }[] }) {
  const { value, pending, error, save } = useStyleAction(props);
  const current = value === 'flex-start' ? 'start' : value === 'flex-end' ? 'end' : value;
  return (
    <div className="inspector-row">
      <span>{props.label}</span>
      <div>
        <Selector label={props.label} isLabelHidden size="sm" width="100%" options={options}
          value={current} placeholder={value || 'Select…'} isDisabled={props.disabled || pending} isLoading={pending}
          onChange={next => { if (next && next !== current) save(() => next); }} />
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  );
}

function MetricRow({ label, fields, format, context }: {
  label: string;
  fields: ReadonlyArray<readonly [StyleProperty, string, string]>;
  format?: FieldFormat;
  context: FieldContext;
}) {
  return (
    <div className="inspector-row" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="metrics">
        {fields.map(([property, label, axis]) => (
          <StyleInput key={property} {...context} {...{ property, label, axis, format }} />
        ))}
      </div>
    </div>
  );
}

function ValueRow({ label, suffix, ...props }: FieldProps & { format?: FieldFormat; suffix?: string }) {
  return (
    <div className="inspector-row">
      <span>{label}{suffix && <small>{suffix}</small>}</span>
      <StyleInput {...props} label={label} />
    </div>
  );
}

const sizeOptions = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'hug', label: 'Hug' },
  { value: 'fill', label: 'Fill' },
];
const sizeOptionsWithSource = [...sizeOptions, { value: 'source', label: 'CSS', disabled: true }];

function SizeRow({ axis, label, editor, selection, disabled }: FieldContext & { axis: SizeAxis; label: string }) {
  const mode = sizeMode(selection.sizing, axis);
  const [error, apply, pending] = useActionState(async (_: string | null, next: SizeMode) => {
    try {
      await editor.writeSize(selection, axis, next);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not save this size.';
    }
  }, null);
  return (
    <div className="inspector-row">
      <span>{label}</span>
      <div>
        <div className="sizing-fields">
          <Selector label={label + ' mode'} isLabelHidden size="sm" width="100%"
            options={mode === 'source' ? sizeOptionsWithSource : sizeOptions}
            value={mode} isDisabled={disabled || pending} isLoading={pending}
            onChange={next => {
              if (next === 'fixed' || next === 'hug' || next === 'fill') startTransition(() => apply(next));
            }} />
          <StyleInput editor={editor} selection={selection} property={axis} label={label}
            disabled={disabled || pending || mode === 'hug' || mode === 'fill'} />
        </div>
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  );
}

export function Inspector({ editor, snapshot }: { editor: EditorSession; snapshot: Snapshot }) {
  const { selection } = snapshot;
  const disabled = !snapshot.sourceReady || snapshot.connection !== 'ready' || snapshot.saving
    || (snapshot.stagedMode && selection?.sharedInstances !== 1);
  const context = selection && { editor, selection, disabled };
  const isFlex = !!selection?.styles.display?.includes('flex');
  const isGrid = !!selection?.styles.display?.includes('grid');
  return (
    <>
      <div className="panel-header">
        <h2>Properties</h2>
        {snapshot.sourceReady && <span className="save-hint"><kbd>Enter</kbd> to {snapshot.stagedMode ? 'stage' : 'save'}</span>}
      </div>
      {snapshot.selectedIds.length > 1 ? (
        <div className="inspector-empty">
          <Icon icon={Frame} size="md" />
          <p>{snapshot.selectedIds.length} layers selected</p>
        </div>
      ) : !selection || !context ? (
        <div className="inspector-empty">
          <Icon icon={MousePointer2} size="md" />
          <p>Select a layer to inspect its layout.</p>
        </div>
      ) : (
        <div className="inspector-scroll" key={selection.instanceId}>
          <section className="selection-summary" aria-label="Selected layer">
            <div className="selection-heading">
              <Icon icon={Frame} size="sm" />
              <strong>{selection.text || selection.tag}</strong>
            </div>
            <span className="selection-source" title={selection.source}>{selection.source.split('/').pop()?.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1')}</span>
            {selection.sharedInstances > 1 && (
              <p className="panel-message">{selection.sharedInstances} layers share this source. {snapshot.stagedMode ? 'Use Instant to edit them together.' : 'Changes apply to all of them.'}</p>
            )}
            {snapshot.error && <p role="alert" className="field-error">{snapshot.error}</p>}
            {!snapshot.sourceReady && !snapshot.error && (
              <p className="panel-message">{selection.source.startsWith('__glide_cst_')
                ? 'No editable source mapping' : 'Loading source mapping…'}</p>
            )}
          </section>
          <section className="inspector-section">
            <div className="inspector-section-heading">
              <h3>Layout</h3>
              {snapshot.removableAutoLayout && <Button label="Remove auto layout" size="sm" variant="ghost"
                isDisabled={disabled || snapshot.interacting || snapshot.hasDraft} onClick={() => void editor.removeAutoLayout()} />}
            </div>
            <StyleSelect {...context} property="display" label="Display" options={displayOptions} />
            {isFlex && <>
              <StyleSelect {...context} property="flexDirection" label="Direction" options={directionOptions} />
              <StyleSelect {...context} property="flexWrap" label="Wrap" options={wrapOptions} />
            </>}
            {(isFlex || isGrid) && <>
              <StyleSelect {...context} property="justifyContent" label="Distribute" options={distributionOptions} />
              <StyleSelect {...context} property="alignItems" label="Align items" options={alignOptions} />
              <MetricRow label="Gap" fields={gapFields} context={context} />
            </>}
            <SizeRow {...context} axis="width" label="Width" />
            <SizeRow {...context} axis="height" label="Height" />
          </section>
          <section className="inspector-section">
            <h3>Spacing <span>px</span></h3>
            <MetricRow label="Padding" fields={paddingFields} context={context} />
            <MetricRow label="Margin" fields={marginFields} format="margin" context={context} />
          </section>
          <section className="inspector-section">
            <h3>Typography</h3>
            <ValueRow {...context} property="fontSize" label="Font size" suffix="px" />
            <StyleSelect {...context} property="fontWeight" label="Weight" options={fontWeights} />
            <ValueRow {...context} property="lineHeight" label="Line height" suffix="px" />
            <StyleSelect {...context} property="textAlign" label="Text align" options={textAlignment} />
            <ValueRow {...context} property="color" label="Text color" format="color" />
          </section>
          <section className="inspector-section">
            <h3>Appearance</h3>
            <ValueRow {...context} property="backgroundColor" label="Fill" format="color" />
            <ValueRow {...context} property="borderRadius" label="Corners" suffix="px" />
            <ValueRow {...context} property="opacity" label="Opacity" format="percent" suffix="%" />
          </section>
        </div>
      )}
    </>
  );
}
