import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@astryxdesign/core/Button';
import type { SourcePreviewFile } from '@srivarsank/core';
import type { StagedChanges } from './staged.js';
import './staged-controls.css';

export function SourceDiff({ files }: { files: SourcePreviewFile[] }) {
  return files.map(({ file, hunks }) => (
    <section className="source-diff-file" key={file} aria-label={file}>
      <h3>{file}</h3>
      <pre tabIndex={0} aria-label={`Diff for ${file}`}><code>
        {hunks.map(({ beforeStart, afterStart, lines }) => (
          <span className="source-diff-hunk" key={`${beforeStart}-${afterStart}`}>
            <span className="source-diff-range">@@ -{beforeStart} +{afterStart} @@</span>
            {lines.map(({ kind, text }, index) => (
              <span className="source-diff-line" key={index} data-kind={kind}>
                <span className="source-diff-sign">{kind === 'add' ? '+' : kind === 'remove' ? '−' : ' '}</span>
                {text}
              </span>
            ))}
          </span>
        ))}
      </code></pre>
    </section>
  ));
}

export function StagedControls({ controller, disabled }: { controller: StagedChanges; disabled?: boolean }) {
  const { mode, count, review, applying } = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const modes = useRef<HTMLSelectElement>(null);
  const titleId = useId();

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && count && !element.open) element.showModal();
    else if ((!open || !count) && element.open) element.close();
  }, [open, count]);

  function openReview() {
    setOpen(true);
    if (!disabled) void controller.review();
  }

  return (
    <div className="staged-controls">
      <select aria-label="Writeback mode" ref={modes} value={mode} disabled={disabled || count > 0 || applying}
        onChange={event => controller.setMode(event.target.value === 'staged' ? 'staged' : 'instant')}>
        <option value="instant">Instant</option>
        <option value="staged">Staged</option>
      </select>
      {count > 0 && <Button label="Review changes" size="sm" variant="secondary" aria-haspopup="dialog"
        endContent={<span className="staged-count" aria-hidden="true">{count}</span>} onClick={openReview} />}
      <dialog ref={dialog} className="staged-dialog" aria-labelledby={titleId}
        onCancel={event => { if (applying) event.preventDefault(); }}
        onClose={() => { setOpen(false); if (!count) modes.current?.focus(); }}>
        <div className="staged-dialog-body">
          <header>
            <div>
              <h2 id={titleId}>Source changes</h2>
              <p>{count} staged {count === 1 ? 'edit' : 'edits'}</p>
            </div>
            <Button label="Close" size="sm" variant="ghost" isDisabled={applying} onClick={() => setOpen(false)} />
          </header>
          <div className="staged-review" aria-busy={review.status === 'loading'}>
            {review.status === 'loading' && <p role="status">Preparing source diff…</p>}
            {review.status === 'idle' && <p role="status">{disabled ? 'Connect to Glide to review the draft.' : 'Review the current draft.'}</p>}
            {review.status === 'error' && <p className="staged-error" role="alert">{review.error}</p>}
            {review.status === 'ready' && (review.files.length ? <SourceDiff files={review.files} /> : <p>No source changes.</p>)}
          </div>
          <footer>
            <Button label="Discard changes" size="sm" variant="ghost" isDisabled={applying} onClick={controller.discard} />
            {review.status === 'ready' ? (
              <Button label="Apply changes" size="sm" variant="primary" isLoading={applying}
                isDisabled={disabled || applying || !review.files.length} onClick={() => void controller.apply()} />
            ) : (
              <Button label="Review diff" size="sm" variant="primary" isDisabled={disabled || review.status === 'loading'}
                onClick={() => void controller.review()} />
            )}
          </footer>
        </div>
      </dialog>
    </div>
  );
}
