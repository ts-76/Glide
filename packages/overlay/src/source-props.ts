/** Self-contained typed inspector embedded into the served editor. */
export function createSourceProps(options: {
  container: HTMLElement; send(message: any): void; selected(): string | null;
  parse(source: string): any; digest(file: string): string | undefined;
  edit(source: string, change: any, digest: string): void;
}) {
  let requestId = 0;
  let requested: { key: string | null; digest?: string } | undefined;
  let rendered: { key: string; digest: string; signature: string } | undefined;

  function selection() {
    const source = options.selected();
    const parsed = source && options.parse(source);
    if (!source || !parsed) return null;
    // The bridge and a save confirmation can use different hashes for the same authored node.
    return { source, parsed, key: JSON.stringify([parsed.file, parsed.line, parsed.column]) };
  }

  function request(preserveView = false) {
    const target = selection();
    const key = target?.key ?? null;
    const digest = target ? options.digest(target.parsed.file) : undefined;
    const sameTarget = requested?.key === key;
    if (sameTarget && requested?.digest === digest) return;
    requested = { key, digest };
    const id = ++requestId;
    if (!target) {
      rendered = undefined;
      options.container.textContent = 'No verified source mapping. Select an authored layer to edit.';
      return;
    }
    if (!sameTarget && !preserveView) {
      rendered = undefined;
      options.container.textContent = 'Reading authored props…';
    }
    if (digest) options.send({ type: 'inspect-props', ...target.parsed, expectedDigest: digest, requestId: id });
  }

  function connected() {
    if (requested) requested.digest = undefined;
    request();
  }

  function accept(message: any) {
    if (message.type !== 'source-props' || message.requestId !== requestId) return;
    const target = selection();
    if (!target || requested?.key !== target.key) return;
    const container = options.container;
    if (!message.success) {
      if (rendered && message.error?.startsWith('STALE_DIGEST')) return;
      rendered = undefined;
      container.textContent = message.error;
      return;
    }

    // A style save can change the file revision without changing any editable props.
    const signature = JSON.stringify([message.scope, message.spread, message.props]);
    if (rendered?.signature === signature) {
      rendered.key = target.key;
      rendered.digest = message.digest;
      return;
    }
    const view = rendered = { key: target.key, digest: message.digest, signature };
    container.replaceChildren();
    const caption = document.createElement('p');
    caption.textContent = message.scope === 'call-site'
      ? 'Call-site props · affects every runtime instance of this authored call site.'
      : 'Source element · edits may affect every render of its containing definition.';
    container.append(caption);
    if (message.spread) {
      const note = document.createElement('p'); note.textContent = 'Spread values are read-only.'; container.append(note);
    }
    for (const prop of message.props) {
      const label = document.createElement('label'); label.className = 'props-row';
      const name = document.createElement('span'); name.textContent = prop.name; name.className = 'props-label'; label.append(name);
      const input = document.createElement(prop.kind === 'enum' ? 'select' : 'input') as HTMLInputElement | HTMLSelectElement;
      input.className = 'props-input'; input.setAttribute('aria-label', prop.name);
      if (prop.kind === 'enum') {
        for (const value of prop.choices) {
          const option = document.createElement('option'); option.value = JSON.stringify(value); option.textContent = String(value); input.append(option);
        }
        input.value = JSON.stringify(prop.value);
      } else {
        const field = input as HTMLInputElement;
        field.type = prop.kind === 'boolean' ? 'checkbox' : prop.kind === 'number' ? 'number' : 'text';
        if (field.type === 'number') field.step = 'any';
        field.checked = prop.value === true; field.value = prop.value === undefined ? '' : String(prop.value);
      }
      input.disabled = !!prop.reason;
      let reason: HTMLElement | null = null;
      if (prop.reason) { input.title = prop.reason; reason = document.createElement('small'); reason.textContent = prop.reason; reason.style.display = 'block'; }
      input.addEventListener('change', () => {
        const active = selection();
        if (rendered !== view || active?.key !== view.key) return;
        const value = prop.kind === 'enum' ? JSON.parse(input.value) : prop.kind === 'boolean' ? (input as HTMLInputElement).checked
          : prop.kind === 'number' ? Number(input.value) : input.value;
        if (prop.kind === 'number' && (!input.value.trim() || !Number.isFinite(value))) return;
        options.edit(active.source, { type: 'prop', property: prop.name, value, scope: message.scope }, view.digest);
      });
      label.append(input); container.append(label);
      // Below the row: inside it, the hint squeezes into a narrow column between the name and the input.
      if (reason) container.append(reason);
    }
    if (!message.props.length) { const note = document.createElement('p'); note.textContent = 'No literal props are authored here.'; container.append(note); }
  }
  return { request, accept, connected };
}
