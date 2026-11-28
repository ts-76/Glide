import { readFileSync } from 'node:fs';

const editorBundles = new Map([
  ['/__glide_assets__/react-editor.js', { file: new URL('./react-editor.js', import.meta.url), contentType: 'text/javascript; charset=utf-8' }],
  ['/__glide_assets__/react-editor.css', { file: new URL('./react-editor.css', import.meta.url), contentType: 'text/css; charset=utf-8' }],
]);

/** Exact allowlist: editor assets never resolve a user-controlled filesystem path. */
export function getEditorAsset(pathname: string) {
  const bundle = editorBundles.get(pathname);
  return bundle ? { body: readFileSync(bundle.file), contentType: bundle.contentType } : null;
}
