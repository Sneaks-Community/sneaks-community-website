// Image detection against throwaway user-assets folders.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { detectHeroImage, detectImage } from '../src/images.ts';

const withFiles = (files, run) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'snksrv-images-'));
    try {
        for (const file of files) {
            // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
            fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
            // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
            fs.writeFileSync(path.join(directory, file), '');
        }
        run(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
};

const MODE_WIDTHS = [800, 1600, 2560];

test('a mode image is an SVG, or every WebP width present in ascending order', () => {
    withFiles([], (dir) => { assert.equal(detectImage(dir, 'modes/surf', MODE_WIDTHS), null); });
    withFiles(['modes/surf.svg', 'modes/surf-800.webp'], (dir) => {
        assert.deepEqual(detectImage(dir, 'modes/surf', MODE_WIDTHS), { src: '/modes/surf.svg', srcset: null });
    });
    withFiles(['modes/surf-2560.webp', 'modes/surf-800.webp'], (dir) => {
        assert.deepEqual(detectImage(dir, 'modes/surf', MODE_WIDTHS), {
            src: '/modes/surf-800.webp',
            srcset: '/modes/surf-800.webp 800w, /modes/surf-2560.webp 2560w',
        });
    });
});

test('the hero is an SVG, a 1600 WebP, or a 1600 WebP with a 2560 one for sharp screens', () => {
    withFiles([], (dir) => { assert.equal(detectHeroImage(dir), null); });
    withFiles(['hero.svg', 'hero-1600.webp'], (dir) => { assert.equal(detectHeroImage(dir), 'svg'); });
    withFiles(['hero-1600.webp'], (dir) => { assert.equal(detectHeroImage(dir), 'webp'); });
    withFiles(['hero-1600.webp', 'hero-2560.webp'], (dir) => { assert.equal(detectHeroImage(dir), 'webp2x'); });
    // The 1600 file is what CSS and the preload name, so a lone 2560 is not enough.
    withFiles(['hero-2560.webp'], (dir) => { assert.equal(detectHeroImage(dir), null); });
});
