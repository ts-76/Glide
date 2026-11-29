import { useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, WrapText } from 'lucide-react';
import { ResetButton, useStyleAction, type FieldContext } from './inspector-fields.js';
import './inspector-layout.css';

const positions = ['start', 'center', 'end'] as const;
const distributed = ['space-between', 'space-around', 'space-evenly'];
const horizontalNames = ['Left', 'Center', 'Right'];
const verticalNames = ['Top', 'Middle', 'Bottom'];

export function alignmentStyles(direction: string, x: number, y: number, justify: string) {
  const column = direction.startsWith('column');
  return {
    justifyContent: distributed.includes(justify) ? justify : positions[column ? y : x],
    alignItems: positions[column ? x : y],
  };
}

function alignmentIndex(value: string, reversed: boolean) {
  switch (value) {
    case 'normal': return reversed ? 2 : 0;
    case 'start': case 'left': return 0;
    case 'center': return 1;
    case 'end': case 'right': return 2;
    case 'flex-start': return reversed ? 2 : 0;
    case 'flex-end': return reversed ? 0 : 2;
    default: return -1;
  }
}

export function alignmentCell(direction: string, wrap: string, justify: string, align: string) {
  const column = direction.startsWith('column');
  const main = distributed.includes(justify) ? 0 : alignmentIndex(justify, direction.endsWith('-reverse'));
  // Normal stretches items on the cross axis, so there is no active dot.
  const cross = align === 'normal' ? -1 : alignmentIndex(align, wrap === 'wrap-reverse');
  return column ? { x: cross, y: main } : { x: main, y: cross };
}

export function FlexLayoutControls(context: FieldContext) {
  const direction = useStyleAction({ ...context, property: 'flexDirection', label: 'Direction' });
  const wrap = useStyleAction({ ...context, property: 'flexWrap', label: 'Wrap' });
  const alignment = useStyleAction({ ...context, property: 'alignItems', label: 'Align items' });
  const currentDirection = direction.value || context.selection.styles.flexDirection || 'row';
  const currentWrap = wrap.value || context.selection.styles.flexWrap || 'nowrap';
  const column = currentDirection.startsWith('column');
  const reversed = currentDirection.endsWith('-reverse');
  const wrapping = currentWrap === 'wrap' || currentWrap === 'wrap-reverse';
  const Horizontal = reversed && !column ? ArrowLeft : ArrowRight;
  const Vertical = reversed && column ? ArrowUp : ArrowDown;
  const disabled = context.disabled || direction.pending || wrap.pending || alignment.pending;
  const alignmentReason = context.styleAccess?.reason?.('justifyContent') ?? alignment.reason;
  const justify = context.styleAccess?.read('justifyContent') || context.selection.styles.justifyContent || 'normal';
  const align = alignment.value || context.selection.styles.alignItems || 'normal';
  const error = direction.error || wrap.error || alignment.error;

  return <>
    <div className="inspector-row">
      <span>Direction</span>
      <div className="inspector-direction">
        <div className="inspector-segments" role="group" aria-label="Direction">
          <button type="button" className="inspector-layout-button" aria-label="Horizontal" aria-pressed={!column}
            title={direction.reason ?? (!column && reversed ? 'Horizontal reverse · switch to horizontal' : 'Horizontal')} disabled={disabled || !!direction.reason}
            onClick={() => { if (currentDirection !== 'row') direction.save(() => 'row'); }}><Horizontal size={14} aria-hidden="true" /></button>
          <button type="button" className="inspector-layout-button" aria-label="Vertical" aria-pressed={column}
            title={direction.reason ?? (column && reversed ? 'Vertical reverse · switch to vertical' : 'Vertical')} disabled={disabled || !!direction.reason}
            onClick={() => { if (currentDirection !== 'column') direction.save(() => 'column'); }}><Vertical size={14} aria-hidden="true" /></button>
        </div>
        {/* Figma keeps wrap beside the direction toggle. */}
        <button type="button" className="inspector-layout-button" aria-label="Wrap" aria-pressed={wrapping}
          title={wrap.reason ?? (currentWrap === 'wrap-reverse' ? 'Wrap reverse · turn wrapping off' : 'Wrap')} disabled={disabled || !!wrap.reason}
          onClick={() => wrap.save(() => wrapping ? 'nowrap' : 'wrap')}><WrapText size={14} aria-hidden="true" /></button>
        {direction.reset && <ResetButton label="Direction" disabled={disabled} onClick={() => direction.reset?.()} />}
        {wrap.reset && <ResetButton label="Wrap" disabled={disabled} onClick={() => wrap.reset?.()} />}
      </div>
    </div>
    <div className="inspector-row">
      <span>Alignment</span>
      <div>
        <div className="inspector-layout-control" title={alignmentReason}>
          <AlignmentGrid key={currentDirection + ':' + distributed.includes(justify)} direction={currentDirection} wrap={currentWrap}
            justify={justify} align={align} disabled={disabled || !!alignmentReason}
            apply={(x, y) => alignment.saveStyles(() => alignmentStyles(currentDirection, x, y, justify))} />
          {alignment.reset && <ResetButton label="Align items" disabled={disabled} onClick={() => alignment.reset?.()} />}
        </div>
        {error && <p role="alert" className="field-error">{error}</p>}
      </div>
    </div>
  </>;
}

function AlignmentGrid({ direction, wrap, justify, align, disabled, apply }: {
  direction: string; wrap: string; justify: string; align: string; disabled: boolean;
  apply(x: number, y: number): void;
}) {
  const column = direction.startsWith('column');
  const spread = distributed.includes(justify);
  const width = spread && !column ? 1 : 3;
  const height = spread && column ? 1 : 3;
  const active = alignmentCell(direction, wrap, justify, align);
  const [focus, setFocus] = useState<{ x: number; y: number }>();
  const tabStop = focus ?? (active.x >= 0 && active.y >= 0 ? active : { x: 0, y: 0 });

  function move(event: KeyboardEvent<HTMLButtonElement>, x: number, y: number) {
    switch (event.key) {
      case 'ArrowLeft': x = Math.max(0, x - 1); break;
      case 'ArrowRight': x = Math.min(width - 1, x + 1); break;
      case 'ArrowUp': y = Math.max(0, y - 1); break;
      case 'ArrowDown': y = Math.min(height - 1, y + 1); break;
      default: return;
    }
    event.preventDefault();
    const buttons = event.currentTarget.parentElement?.querySelectorAll('button');
    buttons?.[y * width + x]?.focus();
  }

  return (
    <div className="inspector-alignment" role="group" aria-label="Alignment"
      data-spread={spread ? (column ? 'column' : 'row') : undefined} data-distribution={spread ? justify : undefined}
      aria-description={spread ? justify.replace('-', ' ') : undefined}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(undefined); }}>
      {Array.from({ length: width * height }, (_, index) => {
        const x = index % width;
        const y = Math.floor(index / width);
        const label = spread ? (column ? horizontalNames[x] : verticalNames[y]) : verticalNames[y] + ' ' + horizontalNames[x].toLowerCase();
        return <button key={index} type="button" className="inspector-alignment-cell"
          aria-label={label} title={label} aria-pressed={active.x === x && active.y === y}
          tabIndex={!disabled && tabStop.x === x && tabStop.y === y ? 0 : -1} aria-disabled={disabled}
          onFocus={() => setFocus({ x, y })} onKeyDown={event => move(event, x, y)}
          onClick={() => { if (!disabled) apply(x, y); }}>
          {spread ? <span className="inspector-alignment-bars" aria-hidden="true"><i /><i /><i /></span>
            : <span className="inspector-alignment-dot" aria-hidden="true" />}
        </button>;
      })}
    </div>
  );
}
