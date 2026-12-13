import { describe, it, expect } from 'vitest';
import { computeManifest, renderBlock, currentBlock } from '../scripts/sw-manifest.mjs';

describe('service worker precache', () => {
  it('sw.js lists exactly the shipped app shell (run `npm run sw` after changing a shipped file)', () => {
    expect(currentBlock()).toBe(renderBlock(computeManifest()));
  });

  it('the walk finds the module graph, the styles, their images and the manifest icons', () => {
    const files = computeManifest().files.map(([f]) => f);
    for (const f of ['index.html', 'js/main.js', 'js/storage.js', 'js/projectFile.js', 'js/rendering/blendOps.js', 'css/main.css',
                     'img/start-button.png', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png']) {
      expect(files).toContain(f);
    }
    expect(files.some((f) => f.startsWith('tests/') || f.startsWith('e2e/') || f === 'js/logger.js')).toBe(false);
  });
});
