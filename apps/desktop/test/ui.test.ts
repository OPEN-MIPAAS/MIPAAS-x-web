import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

async function withUiModule<T>(fn: (mod: typeof import('../src/components/ui')) => Promise<T> | T): Promise<T> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/components/ui.tsx', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    write: false,
  });
  const tmpFile = fileURLToPath(new URL('../node_modules/.ui-test-bundle.mjs', import.meta.url));
  await writeFile(tmpFile, result.outputFiles[0].text);
  try {
    const mod = await import(`${pathToFileURL(tmpFile).href}?t=${Date.now()}`);
    return await fn(mod);
  } finally {
    await rm(tmpFile, { force: true });
  }
}

test('Modal assigns unique aria-labelledby and title id per instance', async () => {
  await withUiModule(({ Modal }) => {
    const html = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Modal, { title: 'First', onClose: () => {}, actions: null }, 'Body 1'),
        React.createElement(Modal, { title: 'Second', onClose: () => {}, actions: null }, 'Body 2'),
      ),
    );
    const labelledBy = [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    const headingIds = [...html.matchAll(/<h3 id="([^"]+)">/g)].map((m) => m[1]);
    assert.equal(labelledBy.length, 2);
    assert.deepEqual(labelledBy, headingIds);
    assert.notEqual(labelledBy[0], labelledBy[1]);
  });
});
