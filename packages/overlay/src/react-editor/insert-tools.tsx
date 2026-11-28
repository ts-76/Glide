import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Frame, Square, Type } from 'lucide-react';
import type { EditorSession } from './session.js';
import { canInsert, type EditorSnapshot, type InsertTool } from './editor-model.js';

const tools = [
  { tool: 'frame', label: 'Frame', shortcut: 'F', icon: Frame },
  { tool: 'rectangle', label: 'Rectangle', shortcut: 'R', icon: Square },
  { tool: 'text', label: 'Text', shortcut: 'T', icon: Type },
] as const satisfies readonly { tool: InsertTool; label: string; shortcut: string; icon: typeof Frame }[];

export function InsertToolButtons({ editor, snapshot }: { editor: EditorSession; snapshot: EditorSnapshot }) {
  return <>{tools.map(({ tool, label, shortcut, icon }) => <IconButton key={tool} label={label}
    tooltip={`${label} (${shortcut})`} aria-keyshortcuts={shortcut} aria-pressed={snapshot.insertTool === tool}
    size="sm" variant="ghost" isDisabled={!canInsert(snapshot)} icon={<Icon icon={icon} size="sm" />}
    onClick={() => editor.setInsertTool(snapshot.insertTool === tool ? null : tool)} />)}</>;
}
