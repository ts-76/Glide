import { Fragment, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { EditorSession } from './session.js';
import type { EditorSnapshot, StructureAction } from './editor-model.js';
import './context-menu.css';

const items: { action: StructureAction; label: string; key: string; separated?: boolean }[] = [
  { action: 'copy', label: 'Copy', key: 'C' },
  { action: 'paste', label: 'Paste', key: 'V' },
  { action: 'duplicate', label: 'Duplicate', key: 'D' },
  { action: 'group', label: 'Group', key: 'G', separated: true },
  { action: 'ungroup', label: 'Ungroup', key: 'Shift+G' },
  { action: 'delete', label: 'Delete', key: 'Delete', separated: true },
];

function shortcutLabel(key: string, mac: boolean) {
  if (key === 'Delete') return mac ? '⌫' : 'Del';
  const shift = key.startsWith('Shift+');
  const letter = shift ? key.slice(6) : key;
  return mac ? (shift ? '⇧' : '') + '⌘' + letter : 'Ctrl+' + (shift ? 'Shift+' : '') + letter;
}

/** CanvasEditing mounts this once. Layers rows can call editor.openContextMenu(point, layer). */
export function ContextMenu({ editor, snapshot }: { editor: EditorSession; snapshot: EditorSnapshot }) {
  const menu = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const point = snapshot.contextMenu;

  useLayoutEffect(() => {
    const element = menu.current;
    if (!point || !element) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rect = element.getBoundingClientRect();
    element.style.left = Math.max(0, Math.min(point.x, window.innerWidth - rect.width)) + 'px';
    element.style.top = Math.max(0, Math.min(point.y, window.innerHeight - rect.height)) + 'px';
    (element.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? element).focus({ preventScroll: true });
    const outside = (event: globalThis.PointerEvent) => {
      if (!element.contains(event.target as Node)) editor.closeContextMenu();
    };
    const close = () => editor.closeContextMenu();
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [editor, point]);

  function close() {
    editor.closeContextMenu();
    previousFocus.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])'));
      const index = options.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
        : event.key === 'ArrowDown' ? (index + 1) % options.length
          : index <= 0 ? options.length - 1 : index - 1;
      options[next]?.focus();
    }
  }

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const contents = point && <div className="glide-structure-menu" ref={menu} role="menu" aria-label="Layer actions"
    tabIndex={-1} onKeyDown={navigate} onContextMenu={event => event.preventDefault()}>
    {items.map(({ action, label, key, separated }) => <Fragment key={action}>
      {separated && <div className="glide-structure-separator" role="separator" />}
      <button type="button" role="menuitem" tabIndex={-1}
      aria-disabled={!editor.canRunStructureAction(action)}
      aria-keyshortcuts={action === 'delete' ? 'Delete Backspace' : `Meta+${key} Control+${key}`}
      onClick={() => {
        if (!editor.canRunStructureAction(action)) return;
        void editor.runStructureAction(action);
        close();
      }}>
      <span>{label}</span>
      <span className="glide-structure-shortcut" aria-hidden="true">{shortcutLabel(key, isMac)}</span>
    </button>
    </Fragment>)}
  </div>;
  return contents && createPortal(contents, document.querySelector('.workbench') ?? document.body);
}
