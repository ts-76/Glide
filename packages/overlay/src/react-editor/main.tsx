import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Icon, type IconType } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Layout, LayoutContent, LayoutHeader, LayoutPanel } from '@astryxdesign/core/Layout';
import { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Toolbar } from '@astryxdesign/core/Toolbar';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import {
  Box, ChevronRight, File, Frame, GripVertical, Hand, Heading, Image, LayoutList, Link2, List, ListOrdered, Maximize,
  Minus, Moon, MousePointer2, PanelLeft, PanelRight, Play, Plus, Redo2, Ruler, Search, Sun, Type, Undo2,
} from 'lucide-react';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './workbench.css';
import './viewport-controls.css';
import { Inspector, SaveHint } from './inspector.js';
import { useStyleScope, type StyleScope } from './inspector-source.js';
import { layerMoveTargets, useLayerReorder } from './layer-reorder.js';
import { CanvasEditing } from './canvas-editing.js';
import { InsertToolButtons } from './insert-tools.js';
import { MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM, useCanvasNavigation } from './canvas-navigation.js';
import type { MoveMode } from './canvas-move.js';
import { RulerGuides, type Guide } from './ruler-guides.js';
import { StagedControls } from './staged-controls.js';
import { createEditorSession, type EditorSession } from './session.js';
import type { EditorSnapshot, Layer } from './editor-model.js';
import { AnnotationCanvas, AnnotationPanel, AnnotationReview, InlineStyleReview, useAnnotations } from './annotations.js';
import type { Annotation, AnnotationAnchor } from '@srivarsank/core';
import type { EditorConfig } from '../editor-html.js';

type Snapshot = EditorSnapshot;
type Panel = 'layers' | 'properties';
type RightTab = 'properties' | 'annotations';
type AnnotationCanvasProps = Pick<Parameters<typeof AnnotationCanvas>[0], 'notes' | 'placing' | 'onPlace' | 'onSelect' | 'center'>;

const compactLayout = window.matchMedia('(max-width: 840px)');
function subscribeToLayout(onChange: () => void) {
  compactLayout.addEventListener('change', onChange);
  return () => compactLayout.removeEventListener('change', onChange);
}
const isCompactLayout = () => compactLayout.matches;

const sectionTag = /^(article|aside|footer|header|main|nav|section)$/;
const graphicTag = /^(circle|defs|ellipse|g|line|path|polygon|polyline|rect|use)$/;

function layerIcon(tag: string): IconType {
  if (/^h[1-6]$/.test(tag)) return Heading;
  if (/^(p|span|strong|em|label|summary)$/.test(tag)) return Type;
  if (tag === 'a') return Link2;
  if (/^(img|picture|svg|video)$/.test(tag)) return Image;
  if (tag === 'ul' || tag === 'menu') return List;
  if (tag === 'ol') return ListOrdered;
  if (tag === 'button' || tag === 'input') return MousePointer2;
  if (sectionTag.test(tag)) return Frame;
  return Box;
}

function matchesLayers(nodes: Layer[], query: string): Layer[] {
  if (!query) return nodes;
  return nodes.flatMap(layer => {
    const children = matchesLayers(layer.children, query);
    const label = [layer.name, layer.text, layer.className, layer.autoLayout && 'Auto layout'].filter(Boolean).join(' ').toLowerCase();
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
  const targets = useMemo(() => layerMoveTargets(snapshot.layers), [snapshot.layers]);
  const canReorder = !search.trim() && !query && revealed &&
    snapshot.connection === 'ready' && !snapshot.interacting && !snapshot.saving && !snapshot.hasDraft;
  const reorder = useLayerReorder(editor, scroll, canReorder, targets);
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
    scroll.current?.querySelector('.layer-select[data-primary="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, query, revealed]);

  function toggle(id: string) {
    setClosed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function render(nodes: Layer[], depth = 0) {
    return (
      <ul className="layer-list" role="list" data-branch={depth > 0 && depth <= 7}
        style={{ '--layer-depth': Math.min(depth, 7) } as CSSProperties}>
        {nodes.map(layer => {
          const open = query || !closed.has(layer.instanceId);
          const selected = snapshot.selectedIds.includes(layer.instanceId);
          const hovered = snapshot.hovered === layer.instanceId;
          const movable = canReorder ? targets.get(layer.instanceId) : undefined;
          const peers = movable && movable.peers.length > 1 ? movable.peers : undefined;
          const label = layer.autoLayout ? 'Auto layout' : layer.text || layer.className?.split(' ')[0] || layer.name;
          return (
            <li key={layer.instanceId}>
              <div className="layer-row" data-selected={selected} data-hovered={hovered}
                data-layer-id={layer.instanceId}
                data-dragged={reorder.dragged === layer.instanceId}
                data-drop={reorder.drop?.id === layer.instanceId ? reorder.drop.position : undefined}
                data-section={depth < 3 && sectionTag.test(layer.name)} data-graphic={graphicTag.test(layer.name)}
                onContextMenu={event => {
                  event.preventDefault();
                  editor.openContextMenu({ x: event.clientX, y: event.clientY }, layer);
                }}
                onPointerEnter={() => { if (!reorder.dragged) editor.hover(layer); }}
                onPointerLeave={() => { if (!reorder.dragged) editor.hover(); }}>
                {layer.children.length ? (
                  <button type="button" className="layer-disclosure" aria-expanded={!!open}
                    aria-label={(open ? 'Collapse ' : 'Expand ') + label} disabled={!!query}
                    onClick={() => toggle(layer.instanceId)}>
                    <Icon icon={ChevronRight} size="xsm" aria-hidden="true" />
                  </button>
                ) : <span className="layer-spacer" aria-hidden="true" />}
                <button type="button" className="layer-select" aria-pressed={selected} data-primary={selectedId === layer.instanceId}
                  aria-keyshortcuts={peers ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                  onKeyDown={peers ? event => reorder.keyboard(event, layer.instanceId, peers) : undefined}
                  onClick={event => editor.select(layer, event.shiftKey)} title={label}>
                  <Icon icon={layer.autoLayout ? LayoutList : layerIcon(layer.name)} size="sm" className="layer-type" aria-hidden="true" />
                  <span className="layer-label">{label}</span>
                </button>
                {movable && <span className="layer-grip" aria-hidden="true" title="Drag to move layer"
                  onPointerDown={event => reorder.start(event, layer.instanceId)}
                  onPointerMove={reorder.move} onPointerUp={reorder.end}
                  onPointerCancel={reorder.cancel} onLostPointerCapture={reorder.cancel}>
                  <Icon icon={GripVertical} size="xsm" />
                </span>}
              </div>
              {open && layer.children.length > 0 && render(layer.children, depth + 1)}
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
          startIcon={Search} placeholder="Filter layers" value={search} onChange={setSearch} hasClear />
      </div>
      <div className="layer-scroll" ref={scroll} aria-label="Canvas layers">
        {results.length ? render(results) : <p className="panel-message">{snapshot.previewReady
          ? (query ? 'No matching layers' : 'No layers available') : 'Loading preview…'}</p>}
      </div>
    </>
  );
}

const viewportPresets = [
  { value: 'desktop', label: 'Desktop' },
  { value: 'tablet', label: 'Tablet', width: 768 },
  { value: 'mobile', label: 'Mobile', width: 390 },
  { value: 'custom', label: 'Custom' },
] satisfies { value: string; label: string; width?: number }[];
const minCustomWidth = 240;
const maxCustomWidth = 4096;
const moveModes = [
  { value: 'auto', label: 'Auto move' },
  { value: 'absolute', label: 'Absolute move' },
];

function Canvas({ editor, viewport, snapshot, annotations, onViewportChange, styleScope }: {
  editor: EditorSession;
  viewport: EditorConfig['viewport'];
  snapshot: Snapshot;
  styleScope: StyleScope;
  annotations?: AnnotationCanvasProps;
  onViewportChange?: (size: { width: number; height: number }) => void;
}) {
  const scene = useRef<HTMLDivElement>(null);
  const artboard = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [sceneSize, setSceneSize] = useState<{ width: number; height: number } | null>(null);
  const [preset, setPreset] = useState(viewportPresets[0]);
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [widthDraft, setWidthDraft] = useState<string | null>(null);
  const [widthError, setWidthError] = useState(false);
  const [rulers, setRulers] = useState(true);
  const [moveMode, setMoveMode] = useState<MoveMode>('auto');
  const [guides, setGuides] = useState<Guide[]>([]);
  const showRulers = rulers && !snapshot.interacting;
  const width = preset.width ?? (preset.value === 'custom' ? customWidth ?? viewport.width : viewport.width);
  const activeGuides = useMemo(() => guides.filter(guide => guide.position <= (guide.axis === 'x' ? width : viewport.height)),
    [guides, width, viewport.height]);
  const fitScale = sceneSize
    ? Math.min(1, Math.max(0.1, Math.min((sceneSize.width - 48) / width, (sceneSize.height - 132) / viewport.height)))
    : 1;
  const navigation = useCanvasNavigation({
    scene, artboard, frame, sceneSize, fitScale, previewUrl: editor.previewUrl,
    interacting: snapshot.interacting, placing: !!snapshot.insertTool,
    selection: snapshot.selection?.rect, multiple: snapshot.selectedIds.length > 1,
    select: () => editor.setInteractionMode(false),
  });
  const { scale } = navigation;
  const attachFrame = useCallback((element: HTMLIFrameElement | null) => {
    frame.current = element;
    editor.attachFrame(element);
  }, [editor]);

  useLayoutEffect(() => {
    onViewportChange?.({ width, height: viewport.height });
  }, [onViewportChange, width, viewport.height]);

  useEffect(() => {
    if (!scene.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSceneSize({ width, height });
    });
    observer.observe(scene.current);
    return () => observer.disconnect();
  }, []);

  function changePreset(value: string) {
    const nextPreset = viewportPresets.find(option => option.value === value);
    if (!nextPreset || nextPreset === preset) return;
    if (nextPreset.value === 'custom' && customWidth === null) {
      setCustomWidth(Math.max(minCustomWidth, Math.min(maxCustomWidth, width)));
    }
    setPreset(nextPreset);
    setWidthDraft(null);
    setWidthError(false);
  }

  function commitWidth() {
    if (widthDraft === null) return;
    const input = widthDraft.trim();
    const pixels = Number(input);
    if (!/^\d+$/.test(input) || pixels < minCustomWidth || pixels > maxCustomWidth) {
      setWidthError(true);
      return;
    }
    setCustomWidth(pixels);
    setWidthDraft(null);
    setWidthError(false);
  }

  return (
    <LayoutContent className="canvas canvas-with-viewport" padding={0} isScrollable={false} role="main" label="Canvas">
      <div className="viewport-controls" role="group" aria-label="Preview viewport">
        <Selector label="Viewport" isLabelHidden size="sm" width={104}
          options={viewportPresets} value={preset.value} onChange={changePreset} />
        {preset.value === 'custom' && (
          <TextInput label="Viewport width" isLabelHidden size="sm" width={100} inputMode="numeric"
            value={widthDraft ?? String(width)} onChange={value => {
              setWidthDraft(value);
              setWidthError(false);
            }} onEnter={commitWidth} onBlur={commitWidth}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setWidthDraft(null);
                setWidthError(false);
              }
            }}
            status={widthError ? { type: 'error', message: `Enter ${minCustomWidth}–${maxCustomWidth} px.` } : undefined}
            statusVariant="tooltip" />
        )}
        <Selector label="Move mode" isLabelHidden size="sm" width={120} options={moveModes} value={moveMode}
          onChange={mode => setMoveMode(mode === 'absolute' ? 'absolute' : 'auto')} />
        <IconButton label="Rulers and guides" tooltip="Toggle rulers and guides" size="sm" variant="ghost"
          isDisabled={snapshot.interacting} aria-pressed={showRulers}
          icon={<Icon icon={Ruler} size="sm" />} onClick={() => setRulers(previous => !previous)} />
      </div>
      <div className="canvas-view" data-rulers={showRulers}>
        <div className="canvas-scroll" ref={scene} data-pan={navigation.canPan} data-panning={navigation.dragging}
          onPointerDownCapture={navigation.startPan} onPointerMove={navigation.movePan}
          onPointerUp={navigation.endPan} onPointerCancel={navigation.endPan} onLostPointerCapture={navigation.endPan}>
          <div className="canvas-stage" style={sceneSize ? {
            '--canvas-gutter-x': `${sceneSize.width}px`, '--canvas-gutter-y': `${sceneSize.height}px`,
          } as CSSProperties : undefined}>
            <div className="artboard-group" style={{ width: width * scale }}>
              <div className="artboard-label">
                <span>{snapshot.title}</span>
                <span className="viewport-size">{width} × {viewport.height}</span>
              </div>
              <div className="artboard-frame" ref={artboard}>
                <Card className="artboard" padding={0} elevation="med" variant="transparent"
                  height={viewport.height * scale} width="100%">
                  <iframe ref={attachFrame} src={editor.previewUrl} title="App preview"
                    style={{ width, height: viewport.height, transform: `scale(${scale})` }} />
                  <CanvasEditing editor={editor} snapshot={snapshot} scale={scale} viewportWidth={width}
                    viewportHeight={viewport.height} moveMode={moveMode} styleScope={styleScope}
                    guides={showRulers ? activeGuides : undefined} />
                  {annotations && snapshot.previewReady && !snapshot.interacting &&
                    <AnnotationCanvas {...annotations} route={snapshot.previewPath} scroll={snapshot.previewScroll}
                      width={width} height={viewport.height} scale={scale} />}
                  {!snapshot.previewReady && <p className="canvas-loading" role="status">Loading live preview…</p>}
                </Card>
              </div>
            </div>
          </div>
        </div>
        {showRulers && <RulerGuides scene={scene} artboard={artboard} width={width} height={viewport.height}
          scale={scale} selection={snapshot.selectedIds.length === 1 ? snapshot.selection?.rect : null}
          guides={guides} onChange={setGuides} />}
      </div>
      {snapshot.actionError && <p className="canvas-error" role="alert">{snapshot.actionError}</p>}
      <Card className="canvas-dock" padding={1} elevation="high">
        <Toolbar label="Canvas tools" size="sm" startContent={
          <div className="canvas-tools">
            <IconButton label="Undo" tooltip="Undo last source change" variant="ghost"
              aria-keyshortcuts="Meta+Z Control+Z"
              isDisabled={!snapshot.canUndo || snapshot.saving || snapshot.interacting || snapshot.hasDraft || snapshot.connection !== 'ready'}
              icon={<Icon icon={Undo2} size="sm" />} onClick={() => void editor.changeHistory('undo')} />
            <IconButton label="Redo" tooltip="Redo last source change" variant="ghost"
              aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z Control+Y"
              isDisabled={!snapshot.canRedo || snapshot.saving || snapshot.interacting || snapshot.hasDraft || snapshot.connection !== 'ready'}
              icon={<Icon icon={Redo2} size="sm" />} onClick={() => void editor.changeHistory('redo')} />
            <span className="tool-divider" aria-hidden="true" />
            <IconButton label="Select" tooltip="Select layers (V)" variant="ghost" aria-keyshortcuts="V"
              isDisabled={!snapshot.previewReady} aria-pressed={!snapshot.interacting && !navigation.hand && !snapshot.insertTool}
              icon={<Icon icon={MousePointer2} size="sm" />} onClick={navigation.selectTool} />
            <IconButton label="Hand tool" tooltip="Hand tool (H)" variant="ghost" aria-keyshortcuts="H"
              isDisabled={!snapshot.previewReady} aria-pressed={!snapshot.interacting && navigation.hand}
              icon={<Icon icon={Hand} size="sm" />} onClick={navigation.handTool} />
            <span className="tool-divider" aria-hidden="true" />
            <InsertToolButtons editor={editor} snapshot={snapshot} />
            <span className="tool-divider" aria-hidden="true" />
            <IconButton label="Preview" tooltip="Interact with the live page" variant="ghost"
              isDisabled={!snapshot.previewReady} aria-pressed={snapshot.interacting}
              icon={<Icon icon={Play} size="sm" />} onClick={() => editor.setInteractionMode(true)} />
            <IconButton label="Add auto layout" tooltip="Add auto layout (Shift+A)" variant="ghost"
              aria-keyshortcuts="Shift+A"
              isDisabled={!snapshot.sourceReady || snapshot.saving || snapshot.interacting || snapshot.hasDraft}
              icon={<Icon icon={LayoutList} size="sm" />} onClick={() => void editor.addAutoLayout()} />
            <span className="tool-divider" aria-hidden="true" />
            <IconButton label="Zoom out" tooltip="Zoom out" variant="ghost" isDisabled={scale <= MIN_CANVAS_ZOOM}
              icon={<Icon icon={Minus} size="sm" />} onClick={() => navigation.stepZoom(-1)} />
            <output aria-label="Zoom">{Math.round(scale * 100)}%</output>
            <IconButton label="Zoom in" tooltip="Zoom in" variant="ghost" isDisabled={scale >= MAX_CANVAS_ZOOM}
              icon={<Icon icon={Plus} size="sm" />} onClick={() => navigation.stepZoom(1)} />
            <IconButton label="Fit" tooltip="Fit page to canvas" variant="ghost"
              icon={<Icon icon={Maximize} size="sm" />} aria-keyshortcuts="Shift+1" onClick={navigation.fit} />
          </div>
        } />
      </Card>
    </LayoutContent>
  );
}

function Editor({ editor, config }: { editor: EditorSession; config: EditorConfig }) {
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const compact = useSyncExternalStore(subscribeToLayout, isCompactLayout);
  const [compactPanel, setCompactPanel] = useState<Panel | null>(null);
  const [panels, setPanels] = useState({ layers: true, properties: true });
  const [appearance, setAppearance] = useState<'light' | 'dark'>('light');
  const layers = useResizable({ defaultSize: 224, minSize: 176, maxSize: 320 });
  const [rightTab, setRightTab] = useState<RightTab>('properties');
  const [placing, setPlacing] = useState(false);
  const [previewViewport, setPreviewViewport] = useState(config.viewport);
  const styleScope = useStyleScope(editor, snapshot, previewViewport.width);
  const capturing = useRef(false);
  const pendingAnnotationJump = useRef<string | undefined>(undefined);
  const annotations = useAnnotations(config, rightTab === 'annotations');
  const properties = useResizable({ defaultSize: 288, minSize: 244, maxSize: 360 });
  const showLayers = compact ? compactPanel === 'layers' : panels.layers;
  const showProperties = compact ? compactPanel === 'properties' : panels.properties;
  const name = snapshot.saving ? 'Saving…'
    : snapshot.connection === 'ready' ? 'Ready' : snapshot.connection === 'connecting' ? 'Connecting…' : 'Disconnected';

  function showAnnotationPanel() {
    setRightTab('annotations');
    if (compact) setCompactPanel('properties');
    else setPanels(previous => previous.properties ? previous : { ...previous, properties: true });
  }

  useEffect(() => {
    if (!placing) return;
    function cancel(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setPlacing(false);
        if (compact) setCompactPanel('properties');
      }
    }
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [placing, compact]);

  function selectTab(tab: RightTab) {
    setRightTab(tab);
    if (tab === 'properties') setPlacing(false);
  }

  function togglePlacing() {
    if (placing) {
      setPlacing(false);
      return;
    }
    if (!snapshot.previewReady) return;
    if (snapshot.interacting) editor.setInteractionMode(false);
    setPlacing(true);
    if (compact) setCompactPanel(null);
  }

  async function composeAnnotation(
    point: { x: number; y: number }, size: { width: number; height: number }, selection?: Snapshot['selection'],
  ) {
    if (capturing.current) return;
    capturing.current = true;
    setPlacing(false);
    const snapshotAtStart = editor.getSnapshot();
    const { previewPath: url, previewScroll: scroll } = snapshotAtStart;
    try {
      const target = await editor.annotationPoint(selection ? undefined : point, selection?.instanceId).catch(() => undefined);
      if (editor.getSnapshot().previewPath !== url) return;
      const anchor: AnnotationAnchor = {
        url, x: Math.max(0, target?.x ?? point.x + scroll.x), y: Math.max(0, target?.y ?? point.y + scroll.y),
        viewportWidth: size.width, viewportHeight: size.height,
        source: target?.source ?? (snapshotAtStart.sourceReady ? selection?.source : undefined),
        label: (target?.label ?? selection?.text ?? selection?.tag)?.trim().slice(0, 160),
      };
      annotations.setComposer({ text: '', anchor });
      showAnnotationPanel();
    } finally {
      capturing.current = false;
    }
  }

  function focusAnnotation(note: Annotation) {
    annotations.setFocus(note.id);
    setPlacing(false);
    showAnnotationPanel();
    if (note.anchor.kind === 'source') {
      pendingAnnotationJump.current = undefined;
      const layer = note.anchor.source && editor.findAnnotationLayer(note.anchor.source);
      if (layer) editor.select(layer);
      return;
    }
    if (note.anchor.url !== snapshot.previewPath) {
      pendingAnnotationJump.current = note.id;
      editor.openAnnotationPath(note.anchor.url);
      return;
    }
    pendingAnnotationJump.current = undefined;
    const layer = note.anchor.source && editor.findAnnotationLayer(note.anchor.source);
    if (layer) editor.select(layer);
    else editor.scrollToAnnotationPoint({ x: note.anchor.x * previewViewport.width / note.anchor.viewportWidth, y: note.anchor.y });
  }

  const focused = annotations.annotations.find(note => note.id === annotations.focus);
  const focusedLayer = focused?.anchor.url === snapshot.previewPath && focused.anchor.source
    ? editor.findAnnotationLayer(focused.anchor.source) : undefined;
  useEffect(() => {
    if (!snapshot.previewReady || !focused || focused.id !== pendingAnnotationJump.current
        || focused.anchor.url !== snapshot.previewPath) return;
    pendingAnnotationJump.current = undefined;
    if (focusedLayer) editor.select(focusedLayer);
    else editor.scrollToAnnotationPoint({
      x: focused.anchor.x * previewViewport.width / focused.anchor.viewportWidth, y: focused.anchor.y,
    });
  }, [editor, focused, focusedLayer, snapshot.previewReady, snapshot.previewPath, previewViewport.width]);
  const selection = snapshot.selection;
  const focusedRect = focusedLayer && selection?.instanceId === focusedLayer.instanceId ? selection.rect : null;
  const center = focusedRect ? { x: focusedRect.x + focusedRect.width / 2, y: focusedRect.y + focusedRect.height / 2 } : undefined;
  const selectableRect = snapshot.selectedIds.length === 1 && snapshot.sourceReady ? selection?.rect : null;

  function togglePanel(panel: Panel) {
    if (compact) setCompactPanel(previous => previous === panel ? null : panel);
    else setPanels(previous => ({ ...previous, [panel]: !previous[panel] }));
  }

  return (
    <Theme theme={neutralTheme} mode={appearance}>
      <Layout className="workbench" data-appearance={appearance} data-compact={compact} padding={0} height="fill"
        header={
          <LayoutHeader role="banner" className="header" hasDivider padding={0}>
            <div className="workbench-header">
              <IconButton label="Layers" tooltip="Toggle layers" size="sm" variant="ghost" aria-expanded={showLayers}
                aria-controls="layers-panel" icon={<Icon icon={PanelLeft} size="sm" />} onClick={() => togglePanel('layers')} />
              <strong className="wordmark">Glide</strong>
              <span className="document-tab" title={snapshot.title}>
                <Icon icon={File} size="sm" />
                <span>{snapshot.title}</span>
              </span>
              <span className="connection-label" data-state={snapshot.connection} role="status">{name}</span>
              <StagedControls controller={editor.staged} disabled={snapshot.connection !== 'ready' || snapshot.saving} />
              {snapshot.connection === 'disconnected' && <Button size="sm" label="Reload" onClick={() => location.reload()} />}
              <IconButton label={appearance === 'light' ? 'Dark appearance' : 'Light appearance'}
                tooltip="Toggle appearance" size="sm" variant="ghost"
                icon={<Icon icon={appearance === 'light' ? Moon : Sun} size="sm" />}
                onClick={() => setAppearance(previous => previous === 'light' ? 'dark' : 'light')} />
              <IconButton label="Properties" tooltip="Toggle properties" size="sm" variant="ghost" aria-expanded={showProperties}
                aria-controls="properties-panel" icon={<Icon icon={PanelRight} size="sm" />} onClick={() => togglePanel('properties')} />
            </div>
          </LayoutHeader>
        }
        start={<>
          <LayoutPanel className="layers-panel workbench-panel" id="layers-panel" hidden={!showLayers}
            padding={0} hasDivider isScrollable={false} role="complementary" label="Layers panel"
            resizable={compact ? undefined : layers.props}>
            <Layers editor={editor} snapshot={snapshot} revealed={showLayers} />
          </LayoutPanel>
          {showLayers && !compact && <ResizeHandle resizable={layers.props} label="Resize layers panel"
            isAlwaysVisible={false} pillPlacement="center" />}
        </>}
        content={<Canvas editor={editor} viewport={config.viewport} snapshot={snapshot} styleScope={styleScope} onViewportChange={setPreviewViewport}
          annotations={config.annotationsUrl && rightTab === 'annotations' ? {
            notes: annotations, center, placing: placing && !annotations.pending,
            onPlace: (point, size) => { void composeAnnotation(point, size); },
            onSelect: focusAnnotation,
          } : undefined} />}
        end={<>
          {showProperties && !compact && <ResizeHandle resizable={properties.props} label="Resize properties panel"
            isReversed isAlwaysVisible={false} pillPlacement="center" />}
          <LayoutPanel className="properties-panel workbench-panel" id="properties-panel" hidden={!showProperties}
            padding={0} hasDivider isScrollable={false} role="complementary" label="Properties panel"
            resizable={compact ? undefined : properties.props}>
            {config.annotationsUrl ? <>
              <div className="annotation-tabs" role="tablist" aria-label="Right panel">
                {(['properties', 'annotations'] as const).map(tab => (
                  <button type="button" key={tab} id={`right-tab-${tab}`} className="annotation-tab"
                    role="tab" aria-selected={rightTab === tab} aria-controls={`right-content-${tab}`}
                    tabIndex={rightTab === tab ? 0 : -1} onClick={() => selectTab(tab)}
                    onKeyDown={event => {
                      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                      event.preventDefault();
                      const next = event.key === 'Home' ? 'properties' : event.key === 'End' ? 'annotations'
                        : tab === 'properties' ? 'annotations' : 'properties';
                      selectTab(next);
                      document.getElementById(`right-tab-${next}`)?.focus();
                    }}>{tab === 'properties' ? 'Properties' : 'Annotations'}</button>
                ))}
                {rightTab === 'properties' && <SaveHint snapshot={snapshot} />}
              </div>
              <div className="annotation-tabpanel" role="tabpanel" id="right-content-properties"
                aria-labelledby="right-tab-properties" hidden={rightTab !== 'properties'}>
                <Inspector editor={editor} snapshot={snapshot} styleScope={styleScope} hasHeader={false} />
              </div>
              <div className="annotation-tabpanel" role="tabpanel" id="right-content-annotations"
                aria-labelledby="right-tab-annotations" hidden={rightTab !== 'annotations'}>
                <AnnotationPanel notes={annotations} placing={placing} canPlace={snapshot.previewReady} onPlace={togglePlacing} onFocus={focusAnnotation}
                  onAddToSelection={selectableRect ? () => {
                    void composeAnnotation({ x: selectableRect.x + selectableRect.width / 2,
                      y: selectableRect.y + selectableRect.height / 2 }, previewViewport, selection);
                  } : undefined} />
              </div>
              <AnnotationReview notes={annotations} isStaged={snapshot.hasDraft} />
              <InlineStyleReview notes={annotations} viewport={{ url: snapshot.previewPath,
                viewportWidth: previewViewport.width, viewportHeight: previewViewport.height }} />
            </> : <Inspector editor={editor} snapshot={snapshot} styleScope={styleScope} />}
          </LayoutPanel>
        </>}
      />
    </Theme>
  );
}

const config = JSON.parse(document.getElementById('editor-config')!.textContent!) as EditorConfig;
const editor = createEditorSession(config, location);
const stop = editor.start();
window.addEventListener('pagehide', event => {
  if (!event.persisted) stop();
});
createRoot(document.getElementById('editor-root')!).render(<Editor editor={editor} config={config} />);
