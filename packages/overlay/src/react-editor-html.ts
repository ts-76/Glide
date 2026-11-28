import type { GlideConfig } from '@srivarsank/core';

export interface ReactEditorConfig {
  token: string;
  hosted: boolean;
  previewUrl: string;
  annotationsUrl?: string;
  viewport: { width: number; height: number };
}

export function getReactEditorHTML(
  config: GlideConfig,
  token: string,
  options: { hosted: boolean; previewOrigin?: string; annotationsUrl?: string }
) {
  const data: ReactEditorConfig = {
    token,
    hosted: options.hosted,
    previewUrl: options.hosted ? '/' : (options.previewOrigin || '') + '/__glide_proxy__/',
    viewport: config.defaultViewport,
    annotationsUrl: options.annotationsUrl,
  };
  const bootstrap = JSON.stringify(data).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Glide Editor</title>
  <link rel="stylesheet" href="/__glide_assets__/react-editor.css">
</head>
<body>
  <div id="editor-root"></div>
  <script id="editor-config" type="application/json">${bootstrap}</script>
  <script src="/__glide_assets__/react-editor.js" defer></script>
</body>
</html>`;
}
