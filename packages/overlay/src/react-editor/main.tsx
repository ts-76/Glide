import { startTransition, useActionState, useDeferredValue, useEffect, useMemo, useOptimistic, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@astryxdesign/core/Button';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './workbench.css';
import { createEditorSession, type EditorSession, type Layer, type PixelProperty, type Selection } from './session.js';
import type { ReactEditorConfig } from '../react-editor-html.js';

type Snapshot = ReturnType<EditorSession['getSnapshot']>;

function matchesLayers(nodes: Layer[], query: string): Layer[] {
  if (!query) return nodes;
  return nodes.flatMap(layer => {
    const children = matchesLayers(layer.children, query);
    const label = [layer.name, layer.text, layer.className].filter(Boolean).join(' ').toLowerCase();
    return children.length || label.includes(query) ? [{ ...layer, children }] : [];
  });
}

function findBranch(layers: Layer[], target: string): string[] | null {
  for (const layer of layers) {
    if (layer.instanceId === target) return [];
    const branch = findBranch(layer.children, target);
    if (branch) return [layer.instanceId, ...branch];
  }
  return null;
}

function Layers({ editor, snapshot, revealed }: { editor: EditorSession; snapshot: Snapshot; revealed: boolean }) {
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search.trim().toLowerCase());
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const scroll = useRef<HTMLDivElement>(null);
  const selectedId = snapshot.selection?.instanceId;
  const [lastSelected, setLastSelected] = useState(selectedId);
  if (selectedId !== lastSelected) {
    setLastSelected(selectedId);
    if (selectedId && closed.size) {
      const branch = findBranch(snapshot.layers, selectedId);
      if (branch?.some(id => closed.has(id))) setClosed(new Set([...closed].filter(id => !branch.includes(id))));
    }
  }
  useEffect(() => {
    scroll.current?.querySelector('.layer-select[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, query, revealed]);

  function toggle(id: string) {
    setClosed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function render(nodes: Layer[]) {
    return (
      <ul className="layer-list">
        {nodes.map(layer => {
          const open = query || !closed.has(layer.instanceId);
          const selected = selectedId === layer.instanceId;
          const hovered = snapshot.hovered === layer.instanceId;
          return (
            <li key={layer.instanceId}>
              <div className="layer-row" data-selected={selected} data-hovered={hovered}
                onPointerEnter={() => editor.hover(layer)} onPointerLeave={() => editor.hover()}>
                {layer.children.length ? (
                  <button type="button" className="layer-disclosure" aria-expanded={!!open}
                    aria-label={(open ? 'Collapse ' : 'Expand ') + layer.name} disabled={!!query}
                    onClick={() => toggle(layer.instanceId)} />
                ) : <span className="layer-spacer" />}
                <button type="button" className="layer-select" aria-pressed={selected}
                  onClick={() => editor.select(layer)} title={layer.text || layer.name}>
                  <span className="layer-type" aria-hidden="true">{layer.name}</span>
                  <span className="layer-label">{layer.text || layer.className?.split(' ')[0] || layer.name}</span>
                </button>
              </div>
              {open && layer.children.length > 0 && render(layer.children)}
            </li>
          );
        })}
      </ul>
    );
  }

  const results = useMemo(() => matchesLayers(snapshot.layers, query), [snapshot.layers, query]);
  return (
    <>
      <div className="panel-header"><h2>Layers</h2></div>
      <div className="layer-search">
        <TextInput label="Filter layers" isLabelHidden type="search" size="sm" width="100%"
          placeholder="Filter layers" value={search} onChange={setSearch} />
      </div>
      <div className="layer-scroll" ref={scroll} aria-label="Canvas layers">
        {results.length ? render(results) : <p className="panel-message">{snapshot.previewReady
          ? (query ? 'No matching layers' : 'No layers available') : 'Loading preview…'}</p>}
      </div>
    </>
  );
}

const sizeFields = [['width', 'Width'], ['height', 'Height']] as const;
const paddingFields = [['paddingTop', 'Top padding'], ['paddingRight', 'Right padding'],
  ['paddingBottom', 'Bottom padding'], ['paddingLeft', 'Left padding']] as const;

function PixelField({ editor, selection, field, label, disabled }: {
  editor: EditorSession;
  selection: Selection;
  field: PixelProperty;
  label: string;
  disabled: boolean;
}) {
  const observed = selection.styles[field];
  const pixels = typeof observed === 'string' && observed.endsWith('px') ? observed.slice(0, -2) : '';
  const [draft, setDraft] = useState<string | null>(null);
  const [optimistic, showPendingValue] = useOptimistic(pixels);
  const [error, save, isPending] = useActionState(async (_: string | null, value: string) => {
    try {
      if (!value.trim()) throw new Error('Enter a pixel value.');
      await editor.write(selection, field, Number(value));
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Glide could not save this value.';
    }
  }, null);

  function commit() {
    if (draft === null || draft === pixels || isPending || disabled) return;
    const value = draft;
    startTransition(() => {
      showPendingValue(value);
      save(value);
    });
    setDraft(null);
  }

  return (
    <div className="metric-field">
      <TextInput label={label} size="sm" width="100%" value={draft ?? optimistic}
        onChange={setDraft} onEnter={commit} isDisabled={disabled || isPending}
        isLoading={isPending} onKeyDown={event => {
          if (event.key === 'Escape') setDraft(null);
        }} />
      {error && <p role="alert" className="field-error">{error}</p>}
    </div>
  );
}

function Inspector({ editor, snapshot }: { editor: EditorSession; snapshot: Snapshot }) {
  const { selection } = snapshot;
  const disabled = !snapshot.sourceReady || snapshot.connection !== 'ready' || snapshot.saving;
  return (
    <>
      <div className="panel-header">
        <h2>Properties</h2>
        {snapshot.sourceReady && <span className="save-hint"><kbd>Enter</kbd> to save</span>}
      </div>
      {!selection ? <p className="panel-message">Select a layer to inspect its layout.</p> : (
        <div className="inspector-scroll" key={selection.instanceId}>
          <section className="selection-summary" aria-label="Selected layer">
            <strong>{selection.text || selection.tag}</strong>
            <span className="selection-source" title={selection.source}>{selection.source.split('/').pop()?.replace(/(:\d+:\d+):[a-f0-9]+$/i, '$1')}</span>
            {selection.sharedInstances > 1 && (
              <p className="panel-message">{selection.sharedInstances} layers share this source. Changes apply to all of them.</p>
            )}
            {snapshot.error && <p role="alert" className="field-error">{snapshot.error}</p>}
            {!snapshot.sourceReady && !snapshot.error && (
              <p className="panel-message">{selection.source.startsWith('__glide_cst_')
                ? 'No editable source mapping' : 'Loading source mapping…'}</p>
            )}
          </section>
          <section className="inspector-section">
            <h3>Size <span>px</span></h3>
            <div className="metrics">{sizeFields.map(([field, label]) => (
              <PixelField key={field} {...{ editor, selection, field, label, disabled }} />
            ))}</div>
          </section>
          <section className="inspector-section">
            <h3>Padding <span>px</span></h3>
            <div className="metrics">{paddingFields.map(([field, label]) => (
              <PixelField key={field} {...{ editor, selection, field, label, disabled }} />
            ))}</div>
          </section>
        </div>
      )}
    </>
  );
}

function Canvas({ editor, viewport, ready }: {
  editor: EditorSession;
  viewport: ReactEditorConfig['viewport'];
  ready: boolean;
}) {
  const scene = useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const scale = zoom ?? fitScale;

  useEffect(() => {
    if (!scene.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setFitScale(Math.min(1, Math.max(0.1, Math.min((width - 48) / viewport.width, (height - 48) / viewport.height))));
    });
    observer.observe(scene.current);
    return () => observer.disconnect();
  }, [viewport]);

  return (
    <main className="canvas" aria-label="Canvas">
      <div className="canvas-header">
        <span className="viewport-size">{viewport.width} × {viewport.height}</span>
        <div className="canvas-controls" aria-label="Canvas zoom">
          <Button size="sm" label="Zoom out" variant="secondary" onClick={() => setZoom(Math.max(0.1, scale - 0.1))}>−</Button>
          <output aria-label="Zoom">{Math.round(scale * 100)}%</output>
          <Button size="sm" label="Zoom in" variant="secondary" onClick={() => setZoom(Math.min(2, scale + 0.1))}>+</Button>
          <Button size="sm" label="Fit" variant="secondary" onClick={() => setZoom(null)} />
        </div>
      </div>
      <div className="canvas-scroll" ref={scene}>
        <div className="artboard" style={{ width: viewport.width * scale, height: viewport.height * scale }}>
          <iframe ref={editor.attachFrame} src={editor.previewUrl} title="App preview"
            style={{ width: viewport.width, height: viewport.height, transform: `scale(${scale})` }} />
          {!ready && <p className="canvas-loading" role="status">Loading live preview…</p>}
        </div>
      </div>
    </main>
  );
}

function Editor({ editor, config }: { editor: EditorSession; config: ReactEditorConfig }) {
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const [panel, setPanel] = useState<'layers' | 'properties' | null>(null);
  const name = snapshot.saving ? 'Saving…'
    : snapshot.connection === 'ready' ? 'Instant' : snapshot.connection === 'connecting' ? 'Connecting…' : 'Disconnected';
  const toggle = (key: 'layers' | 'properties') => setPanel(previous => previous === key ? null : key);

  return (
    <Theme theme={neutralTheme} mode="dark">
      <div className="workbench" data-panel={panel}>
        <header className="workbench-header">
          <a className="wordmark" href={location.pathname}>Glide</a>
          <div className="compact-panels">
            <Button size="sm" label="Layers" aria-expanded={panel === 'layers'} onClick={() => toggle('layers')} />
            <Button size="sm" label="Properties" aria-expanded={panel === 'properties'} onClick={() => toggle('properties')} />
          </div>
          <span className="connection-label" data-state={snapshot.connection} role="status">{name}</span>
          {snapshot.connection === 'disconnected'
            ? <Button size="sm" label="Reload" onClick={() => location.reload()} />
            : <a className="classic-link" href={location.pathname}>Classic editor</a>}
        </header>
        <aside className="layers-panel" aria-label="Layers panel">
          <Layers editor={editor} snapshot={snapshot} revealed={panel === 'layers'} />
        </aside>
        <Canvas editor={editor} viewport={config.viewport} ready={snapshot.previewReady} />
        <aside className="properties-panel" aria-label="Properties panel"><Inspector editor={editor} snapshot={snapshot} /></aside>
      </div>
    </Theme>
  );
}

const config = JSON.parse(document.getElementById('editor-config')!.textContent!) as ReactEditorConfig;
const editor = createEditorSession(config, location);
const stop = editor.start();
window.addEventListener('pagehide', event => {
  if (!event.persisted) stop();
});
createRoot(document.getElementById('editor-root')!).render(<Editor editor={editor} config={config} />);
