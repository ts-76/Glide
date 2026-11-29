import { afterEach, describe, expect, it } from 'vitest';
import { contentDigest } from '../../packages/server/src/mutation-service.js';
import { closeTestProjects, request, startTestProject } from './server-fixture.js';

type Project = Awaited<ReturnType<typeof startTestProject>>;

function target(project: Project, file = 'App.tsx') {
  const source = project.read(file);
  const lines = source.split('\n');
  const line = lines.findIndex(text => text.includes('<div'));
  return { file, line: line + 1, column: lines[line].indexOf('<div') + 1, expectedDigest: contentDigest(source) };
}

async function inspect(project: Project, overrides: Record<string, unknown> = {}) {
  const socket = await project.connect();
  try {
    return await request(socket, { type: 'inspect-style-sources', requestId: 'inspect-1', ...target(project), ...overrides }, 'style-sources');
  } finally {
    socket.close();
  }
}

const stylexSource = [
  "import stylex from '@stylexjs/stylex'",
  "const styles = stylex.create({ base: { padding: 16, color: 'red' } })",
  'const App = () => <div {...stylex.props(styles.base)}>Before</div>',
  '',
].join('\n');

afterEach(closeTestProjects);

describe('style source inspection and writes', () => {
  it('reports Tailwind version, sorted px breakpoints and authored classes', async () => {
    const project = await startTestProject('const App = () => <div className="pt-4 tablet:hover:pt-8" />');
    project.write('style.css', '@import "tailwindcss"; @theme { --breakpoint-*: initial; --breakpoint-tablet: 47rem; --breakpoint-compact: 30em; --breakpoint-small: 300px; }');
    expect(await inspect(project)).toMatchObject({
      type: 'style-sources', requestId: 'inspect-1', success: true, sources: {
        digest: contentDigest(project.read()),
        tailwind: {
          available: true, version: 4,
          breakpoints: [
            { name: 'small', minWidth: 300 }, { name: 'compact', minWidth: 480 }, { name: 'tablet', minWidth: 752 },
          ],
          classes: [
            { property: 'paddingTop', className: 'pt-4', variants: [], origin: 'literal' },
            { property: 'paddingTop', className: 'tablet:hover:pt-8', variants: ['tablet', 'hover'], origin: 'literal' },
          ],
        },
        stylex: [], cssModules: [],
      },
    });
  });

  it.each([
    ['App.html', '<div class="pt-4"></div>'],
    ['App.astro', '<div class="pt-4"></div>'],
    ['App.svelte', '<div class="pt-4"></div>'],
    ['App.vue', '<template><div class="pt-4"></div></template>'],
  ])('reports literal Tailwind classes from %s', async (file, source) => {
    const project = await startTestProject('const App = () => <div />');
    project.write(file, source);
    project.write('tailwind.config.js', 'module.exports = {}');
    expect(await inspect(project, target(project, file))).toMatchObject({
      success: true, sources: { tailwind: { available: true, classes: [
        { property: 'paddingTop', className: 'pt-4', variants: [], origin: 'literal' },
      ] }, stylex: [], cssModules: [] },
    });
  });

  it('reports a local StyleX reference with its authored values', async () => {
    const project = await startTestProject(stylexSource);
    const reply = await inspect(project);
    expect(reply.success).toBe(true);
    expect(reply.sources.stylex).toEqual([{
      variable: 'styles', key: 'base', order: 0, conditional: false, editable: true,
      values: [
        { property: 'padding', value: 16, conditions: {} },
        { property: 'color', value: 'red', conditions: {} },
      ],
    }]);
  });

  it('lists a CSS module selector and the writable base and nested SCSS media rules', async () => {
    const project = await startTestProject("import css from './Card.module.scss';\nconst App = () => <div className={css.card} />");
    const stylesheet = ':local(.card) { padding: 16px; @media (min-width: 48rem) { padding: 24px; } }';
    project.write('Card.module.scss', stylesheet);
    const reply = await inspect(project);
    expect(reply.success).toBe(true);
    expect(reply.sources.cssModules).toEqual([{
      file: 'Card.module.scss', local: 'card', selector: '.card', conditional: false, editable: true,
      rules: [{ media: null }, { media: '(min-width: 48rem)' }],
    }]);

    const socket = await project.connect();
    try {
      const { file, selector, rules } = reply.sources.cssModules[0];
      expect(await request(socket, {
        type: 'edit', transactionId: 'css-module-edit', file, line: 1, column: 1, expectedDigest: contentDigest(stylesheet),
        change: { type: 'css-rule', value: { selector, media: rules[1].media, property: 'padding', value: '32px' } },
      })).toMatchObject({ success: true });
      expect(project.read(file)).toBe(stylesheet.replace('24px', '32px'));
    } finally {
      socket.close();
    }
  });

  it('rejects stale digests and paths outside the project', async () => {
    const project = await startTestProject(stylexSource);
    expect(await inspect(project, { expectedDigest: contentDigest('stale') }))
      .toMatchObject({ success: false, error: expect.stringMatching(/^STALE_DIGEST:/) });
    expect(await inspect(project, { file: '../App.tsx' }))
      .toMatchObject({ success: false, error: expect.stringMatching(/^INVALID_PATH:/) });
    project.write('App.tsx', "import css from '../Card.module.css';\nconst App = () => <div className={css.card} />");
    expect(await inspect(project)).toMatchObject({ success: false, error: expect.stringMatching(/^INVALID_PATH:/) });
  });

  it('previews and commits a mixed batch and restores the exact bytes with one Undo', async () => {
    const project = await startTestProject(stylexSource);
    const socket = await project.connect();
    try {
      const edits = [
        { ...target(project), change: { type: 'stylex', variable: 'styles', key: 'base', styles: { padding: '24px' } } },
        { ...target(project), change: { type: 'stylex', variable: 'styles', key: 'base', styles: { color: 'blue' }, condition: { pseudo: 'hover' } } },
        { ...target(project), change: { type: 'text', value: 'After' } },
      ];
      const preview = await request(socket, { type: 'preview-batch', requestId: 'preview-1', edits }, 'source-preview');
      expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, files: [expect.objectContaining({ file: 'App.tsx' })] });
      expect(project.read()).toBe(stylexSource);
      const expected = stylexSource.replace("padding: 16, color: 'red'", "padding: 24, color: { default: 'red', ':hover': 'blue' }")
        .replace('>Before</div>', '>After</div>');
      const reply = await request(socket, { type: 'batch-edit', batchId: 'stylex-batch', edits });
      expect(reply).toMatchObject({ success: true, changedFiles: [{ newDigest: contentDigest(expected) }],
        selectionRemaps: expect.arrayContaining([expect.objectContaining({ newDigest: contentDigest(expected) })]) });
      expect(project.read()).toBe(expected);
      expect(await request(socket, { type: 'undo' })).toMatchObject({ success: true });
      expect(project.read()).toBe(stylexSource);
    } finally {
      socket.close();
    }
  });

  it('refuses a StyleX edit through a conditional reference without writing the file', async () => {
    const source = stylexSource.replace('props(styles.base)', 'props(selected && styles.base)');
    const project = await startTestProject(source);
    expect((await inspect(project)).sources.stylex[0]).toMatchObject({ conditional: true, editable: false });
    const socket = await project.connect();
    try {
      expect(await request(socket, {
        type: 'edit', transactionId: 'refused-edit', ...target(project),
        change: { type: 'stylex', variable: 'styles', key: 'base', styles: { padding: '24px' }, condition: { pseudo: 'hover' } },
      })).toMatchObject({ success: false, error: expect.stringMatching(/^UNSUPPORTED_OPERATION: Conditional StyleX/) });
      expect(project.read()).toBe(source);
    } finally {
      socket.close();
    }
  });
});
