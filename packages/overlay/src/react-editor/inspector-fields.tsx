import { startTransition, useActionState, useOptimistic, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { parseColor } from '@srivarsank/core';
import { RotateCcw } from 'lucide-react';
import type { EditorSession } from './session.js';
import type { Selection, StyleProperty } from './editor-model.js';

export interface FieldContext {
  editor: EditorSession;
  selection: Selection;
  disabled: boolean;
  styleAccess?: {
    read(property: StyleProperty): string | undefined;
    write(property: StyleProperty, value: string): Promise<void>;
    writeMany?(styles: Partial<Record<StyleProperty, string>>): Promise<void>;
    reason?(property: StyleProperty): string | undefined;
    scoped?: boolean;
    canReset?(property: StyleProperty): boolean;
    reset?(property: StyleProperty): Promise<void>;
  };
}

type FieldProps = FieldContext & { property: StyleProperty; label: string };
type FieldFormat = 'length' | 'css' | 'grid' | 'percent' | 'color';
type StyleValues = Partial<Record<StyleProperty, string>>;
type StyleCommand = ({ resolveStyles(): StyleValues } | { reset: true }) & { onSaved?: () => void };

export function useStyleAction({ editor, selection, property, styleAccess }: FieldProps) {
  const authoredSize = property === 'width' || property === 'height' ? selection.sizing[property] : '';
  const observed = styleAccess?.read(property) ?? (authoredSize || selection.styles[property] || '');
  const reason = styleAccess?.reason?.(property);
  const [value, showPendingValue] = useOptimistic(observed);
  const [error, action, pending] = useActionState(async (_: string | null, command: StyleCommand) => {
    try {
      if ('reset' in command) await styleAccess?.reset?.(property);
      else {
        const styles = command.resolveStyles();
        const cssValue = styles[property];
        if (cssValue !== undefined) showPendingValue(cssValue);
        if (styleAccess?.writeMany) await styleAccess.writeMany(styles);
        else if (!styleAccess) await editor.writeAutoStyles(selection, styles);
        else if (cssValue !== undefined && Object.keys(styles).length === 1) await styleAccess.write(property, cssValue);
        else throw new Error('This style source cannot save multiple values together.');
      }
      command.onSaved?.();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not save this value.';
    }
  }, null);
  return {
    value, error, pending, reason,
    save(resolveValue: () => string, onSaved?: () => void) {
      if (reason) return;
      startTransition(() => action({ resolveStyles: () => ({ [property]: resolveValue() }), onSaved }));
    },
    saveStyles(resolveStyles: () => StyleValues, onSaved?: () => void) {
      if (reason) return;
      startTransition(() => action({ resolveStyles, onSaved }));
    },
    reset: styleAccess?.reset && styleAccess.canReset?.(property)
      ? (onSaved?: () => void) => startTransition(() => action({ reset: true, onSaved }))
      : undefined,
  };
}

const decimal = /^-?(?:\d+\.?\d*|\.\d+)$/;

const longPixels = /^(-?\d+\.\d{3,})px$/;

function inputValue(value: string, format: FieldFormat) {
  if (format === 'percent' && decimal.test(value)) return String(Math.round(Number(value) * 10000) / 100);
  const pixels = format === 'length' && longPixels.exec(value);
  if (pixels) return Math.round(Number(pixels[1]) * 100) / 100 + 'px';
  return value;
}

function cssValue(draft: string, format: FieldFormat) {
  const value = draft.trim();
  if (!value) throw new Error('Enter a CSS value.');
  if (format === 'percent') {
    const amount = value.endsWith('%') ? value.slice(0, -1) : value;
    const number = Number(amount);
    if (!decimal.test(amount) || number < 0 || number > 100) throw new Error('Enter a percentage from 0 to 100.');
    return String(number / 100);
  }
  if (format === 'grid' && /^\d+$/.test(value)) {
    const count = Number(value);
    if (count < 1 || count > 64) throw new Error('Enter a track count from 1 to 64.');
    return `repeat(${count}, minmax(0, 1fr))`;
  }
  return format === 'length' && decimal.test(value) ? value + 'px' : value;
}

function toHex(color: NonNullable<ReturnType<typeof parseColor>>) {
  const channel = (value: number) => Math.min(255, Math.max(0, Math.round(value))).toString(16).padStart(2, '0');
  return '#' + channel(color.r) + channel(color.g) + channel(color.b);
}

function colorWithAlpha(hex: string, alpha: number) {
  const color = parseColor(hex);
  return color && alpha < 1 ? `rgb(${color.r} ${color.g} ${color.b} / ${alpha})` : hex;
}

export function ResetButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick(): void }) {
  const name = 'Reset ' + label;
  return <IconButton label={name} tooltip={name} size="sm" variant="ghost" isDisabled={disabled}
    icon={<Icon icon={RotateCcw} size="sm" />} onClick={onClick} />;
}

export function StyleInput({ axis, format = 'length', placeholder, stylesForValue, ...props }: FieldProps & {
  axis?: string;
  format?: FieldFormat;
  placeholder?: string;
  stylesForValue?(value: string): StyleValues;
}) {
  const { value, pending, error, reason, saveStyles, reset } = useStyleAction(props);
  const [draft, setDraft] = useState<string | null>(null);
  const observed = inputValue(value, format);
  const visual = draft ?? observed;
  const disabled = props.disabled || pending || !!reason;
  const dirty = draft !== null && draft.trim() !== observed;
  const color = format === 'color' && visual !== 'Mixed'
    ? parseColor(visual) ?? parseColor(props.selection.styles[props.property] ?? '') : null;
  const alpha = color ? Math.round(Math.max(0, Math.min(1, color.a)) * 100) : 100;
  const hex = color ? toHex(color) : '#000000';

  function commit() {
    if (draft === null || disabled || !dirty) return;
    saveStyles(() => {
      try {
        const next = cssValue(draft, format);
        const property = props.property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
        if (!CSS.supports(property, next)) {
          throw new Error(/^-[\d.]+$/.test(draft.trim()) && format === 'length'
            ? 'Enter a non-negative pixel value.' : 'Enter a valid CSS value.');
        }
        return stylesForValue?.(next) ?? { [props.property]: next };
      } catch (error) {
        setDraft(null);
        throw error;
      }
    }, () => setDraft(null));
  }

  return (
    <div className="metric-field" title={reason}>
      <div className="metric-control" data-prefixed={!!axis} data-color={format === 'color'} data-reset={!!reset}>
        {axis && <span className="metric-axis" aria-hidden="true">{axis}</span>}
        {format === 'color' && <input type="color" className="inspector-swatch" aria-label={props.label + ' picker'}
          value={hex} disabled={disabled} onChange={event => setDraft(colorWithAlpha(event.currentTarget.value, alpha / 100))} />}
        <TextInput label={props.label} isLabelHidden size="sm" width="100%"
          inputMode={format === 'percent' ? 'decimal' : 'text'} value={visual}
          placeholder={placeholder ?? (value === 'normal' ? 'Auto' : value)}
          onChange={setDraft} onEnter={commit} isDisabled={disabled}
          isLoading={pending} onKeyDown={event => {
            if (event.key === 'Escape') setDraft(null);
          }} />
        {reset && <ResetButton label={props.label} disabled={disabled} onClick={() => reset(() => setDraft(null))} />}
      </div>
      {format === 'color' && <div className="inspector-alpha">
        <input type="range" aria-label={props.label + ' alpha'} min={0} max={100} value={alpha}
          disabled={disabled || !color}
          onChange={event => setDraft(colorWithAlpha(hex, event.currentTarget.valueAsNumber / 100))} />
        <span aria-hidden="true">{alpha}%</span>
        {dirty && <Button label="Apply" aria-label={'Apply ' + props.label} size="sm" variant="ghost"
          isDisabled={disabled} onClick={commit} />}
      </div>}
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  );
}

export function StyleSelect({ options, placeholder, ...props }: FieldProps & {
  options: { value: string; label: string }[];
  placeholder?: string;
}) {
  const { value, pending, error, reason, save, reset } = useStyleAction(props);
  const disabled = props.disabled || pending || !!reason;
  const current = value === 'flex-start' ? 'start' : value === 'flex-end' ? 'end' : value;
  return (
    <div className="inspector-row" title={reason}>
      <span>{props.label}</span>
      <div>
        <div className="metric-control" data-reset={!!reset}>
          <Selector label={props.label} isLabelHidden size="sm" width="100%" options={options}
            value={current} placeholder={placeholder ?? (value || 'Select…')} isDisabled={disabled} isLoading={pending}
            onChange={next => { if (next && next !== current) save(() => next); }} />
          {reset && <ResetButton label={props.label} disabled={disabled} onClick={() => reset()} />}
        </div>
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  );
}

export function MetricRow({ label, fields, format, context }: {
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

export function ValueRow({ label, suffix, ...props }: Parameters<typeof StyleInput>[0] & { suffix?: string }) {
  return (
    <div className="inspector-row">
      <span>{label}{suffix && <small>{suffix}</small>}</span>
      <StyleInput {...props} label={label} />
    </div>
  );
}
