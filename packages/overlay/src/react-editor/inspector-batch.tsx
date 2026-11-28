import { Frame } from 'lucide-react';
import { Icon } from '@astryxdesign/core/Icon';
import type { EditorSession } from './session.js';
import type { Selection } from './editor-model.js';
import { ValueRow, type FieldContext } from './inspector-fields.js';

export function BatchInspector({ editor, selection, ids, disabled }: {
  editor: EditorSession;
  selection: Selection;
  ids: string[];
  disabled: boolean;
}) {
  const context: FieldContext = {
    editor, selection, disabled,
    styleAccess: {
      read(property) {
        const values = ids.map(id => editor.batchStyle(id, property) ?? '');
        return values.every(value => value === values[0]) ? values[0] : 'Mixed';
      },
      write(property, value) { return editor.writeSelectedStyles(ids, { [property]: value }); },
    },
  };

  return <div className="inspector-scroll">
    <section className="selection-summary" aria-label="Selected layers">
      <div className="selection-heading">
        <Icon icon={Frame} size="sm" />
        <strong>{ids.length} layers selected</strong>
      </div>
    </section>
    <section className="inspector-section" aria-label="Shared appearance">
      <h3>Appearance</h3>
      <ValueRow {...context} property="backgroundColor" label="Fill" format="color" />
      <ValueRow {...context} property="borderRadius" label="Corners" />
      <ValueRow {...context} property="opacity" label="Opacity" format="percent" />
    </section>
    <section className="inspector-section" aria-label="Shared spacing">
      <h3>Spacing</h3>
      <ValueRow {...context} property="rowGap" label="Row gap" />
      <ValueRow {...context} property="columnGap" label="Column gap" />
      <ValueRow {...context} property="paddingTop" label="Top padding" />
      <ValueRow {...context} property="paddingRight" label="Right padding" />
      <ValueRow {...context} property="paddingBottom" label="Bottom padding" />
      <ValueRow {...context} property="paddingLeft" label="Left padding" />
    </section>
  </div>;
}
