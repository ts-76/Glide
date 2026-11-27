import { describe, expect, test } from 'vitest';
import { parse } from '@babel/parser';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { glideSourceStamping } from '../../packages/vite-plugin/src/index.js';
import { stampJSX } from '../../packages/vite-plugin/src/stamp-jsx.js';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('glideSourceStamping Vite Plugin', () => {
  test('injects data-gl-source attributes in dev mode', () => {
    const plugin = glideSourceStamping();

    // Simulate configResolved for serve (dev mode)
    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'serve', root: '/project' } as any);
    }

    const code = `
      export function App() {
        return (
          <div className="container">
            <h1>Hello World</h1>
            <p>Test</p>
          </div>
        );
      }
    `;

    const filePath = '/project/src/App.tsx';

    if (plugin.transform) {
      const result = (plugin.transform as any).handler.call({} as any, code, filePath);
      expect(result).not.toBeNull();

      const transformedCode = (result as any).code;
      expect(transformedCode).toContain('project/src/App.tsx:4:11"');
      expect(transformedCode).toContain('project/src/App.tsx:5:13"');
      expect(transformedCode).toContain('project/src/App.tsx:6:13"');
      // Bridge is injected via transformIndexHtml, NOT as a module import
      expect(transformedCode).not.toContain("import { GlideBridge");
    } else {
      throw new Error('transform method not found on plugin');
    }
  });

  test('injects inline bridge script into index.html in dev mode', () => {
    const plugin = glideSourceStamping();

    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'serve', root: '/project' } as any);
    }

    const html = '<html><head></head><body></body></html>';

    if (plugin.transformIndexHtml) {
      const result = (plugin.transformIndexHtml as any).handler(html);
      expect(result).toContain('__glide_initialized__');
      expect(result).toContain('data-gl-source');
      expect(result).toContain('<script>');
    } else {
      throw new Error('transformIndexHtml not found on plugin');
    }
  });

  test('does not inject data-gl-source in production build mode', () => {
    const plugin = glideSourceStamping();

    // Simulate configResolved for build (production mode)
    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'build', root: '/project' } as any);
    }

    const code = `
      export function App() {
        return (
          <div className="container">
            <h1>Hello World</h1>
          </div>
        );
      }
    `;

    const filePath = '/project/src/App.tsx';

    if (plugin.transform) {
      const result = (plugin.transform as any).handler.call({} as any, code, filePath);
      expect(result).toBeNull();
    }
  });

  test('skips node_modules files', () => {
    const plugin = glideSourceStamping();

    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'serve', root: '/project' } as any);
    }

    const code = `<div>Test</div>`;
    const filePath = '/project/node_modules/library/App.tsx';

    if (plugin.transform) {
      const result = (plugin.transform as any).handler.call({} as any, code, filePath);
      expect(result).toBeNull();
    }
  });

  test('skips non-JSX/TSX files', () => {
    const plugin = glideSourceStamping();

    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'serve', root: '/project' } as any);
    }

    const code = `const a = 1;`;
    const filePath = '/project/src/index.ts';

    if (plugin.transform) {
      const result = (plugin.transform as any).handler.call({} as any, code, filePath);
      expect(result).toBeNull();
    }
  });

  test('never injects legacy position sidecars into the development app', () => {
    const plugin = glideSourceStamping();

    const mockRoot = path.resolve(__dirname, '../../tmp-test-root');
    if (!fs.existsSync(mockRoot)) {
      fs.mkdirSync(mockRoot, { recursive: true });
    }
    const posFile = path.join(mockRoot, 'glide-positions.json');
    const mockPositions = {
      'src/App.tsx:10:5': { position: 'relative', left: '10px' },
      'src/App.tsx:20:5': null
    };
    fs.writeFileSync(posFile, JSON.stringify(mockPositions), 'utf-8');

    if (plugin.configResolved && typeof plugin.configResolved === 'function') {
      plugin.configResolved({ command: 'serve', root: mockRoot } as any);
    }

    try {
      if (plugin.transformIndexHtml) {
        const html = '<html><head></head><body></body></html>';
        const result = (plugin.transformIndexHtml as any).handler(html);

        expect(result).not.toContain('src/App.tsx:10:5');
        expect(result).not.toContain('__glide_positions__');
        expect(result).not.toContain('glide:positions-updated');
        expect(result).not.toContain('src/App.tsx:20:5');
      }
    } finally {
      if (fs.existsSync(posFile)) {
        fs.unlinkSync(posFile);
      }
      if (fs.existsSync(mockRoot)) {
        fs.rmdirSync(mockRoot);
      }
    }
  });
});

describe('JSX source stamping', () => {
  test('edits only opening tags and respects spread, nested JSX, type arguments and existing stamps', () => {
    const filename = path.resolve('src/App.tsx').replace(/\\/g, '/');
    const code = [
      '// keep the comment, tabs and quotes',
      "\tconst view = <Panel {...props} title={<strong>公開</strong>}>",
      "\t  <Item<string> />",
      "\t  <span data-src={provided} />",
      "\t</Panel>",
    ].join('\n');
    const stamped = stampJSX(code, filename, 'data-src');
    expect(stamped.code).toBe([
      '// keep the comment, tabs and quotes',
      `\tconst view = <Panel {...props} title={<strong data-src="${filename}:2:40">公開</strong>} data-src="${filename}:2:15">`,
      `\t  <Item<string> data-src="${filename}:3:4" />`,
      "\t  <span data-src={provided} />",
      "\t</Panel>",
    ].join('\n'));
  });

  test('escapes characters in source paths without changing the decoded attribute value', () => {
    const filename = 'a&b"c.tsx';
    const stamped = stampJSX('const el = <button />', filename, 'data-gl-source');
    const ast = parse(stamped.code, { plugins: ['jsx', 'typescript'] });
    const declaration = ast.program.body[0];
    expect(declaration).toMatchObject({
      type: 'VariableDeclaration',
      declarations: [{ init: { openingElement: { attributes: [{
        name: { name: 'data-gl-source' },
        value: { value: `${path.resolve(filename).replace(/\\/g, '/')}:1:12` },
      }] } } }],
    });
  });

  test.each([
    ['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['line separator', '\u2028'], ['paragraph separator', '\u2029'],
  ])('maps unchanged JSX text back to its authored position with %s endings', (_, newline) => {
    const original = ['const title = "🧪"', '\tconst el = <span>公開</span>', 'void el'].join(newline);
    const stamped = stampJSX(original, 'App.tsx', 'data-gl-source');
    const emittedLine = stamped.code.split(newline)[1];
    const originalLine = original.split(newline)[1];
    expect(stamped.code.split(newline)).toHaveLength(3);
    expect(stamped.map.sourcesContent).toEqual([original]);
    expect(originalPositionFor(new TraceMap(stamped.map), { line: 2, column: emittedLine.indexOf('公開') })).toMatchObject({
      source: 'App.tsx',
      line: 2,
      column: originalLine.indexOf('公開'),
    });
  });
});
