// Finds operator images in user-assets by file name; nothing is configured.
import fs from 'node:fs';
import path from 'node:path';

import type { ImageSet } from './markup.js';

// `base` is relative to `directory`, e.g. modes/surf. An SVG wins; otherwise every WebP width present.
export const detectImage = (directory: string, base: string, widths: readonly number[]): ImageSet | null => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- base is a fixed name or a pattern-checked mode id
    const exists = (file: string): boolean => fs.existsSync(path.join(directory, file));
    if (exists(`${base}.svg`)) return { src: `/${base}.svg`, srcset: null };
    const present = widths.filter((width) => exists(`${base}-${String(width)}.webp`)).sort((a, b) => a - b);
    if (present.length === 0) return null;
    return {
        src: `/${base}-${String(present[0])}.webp`,
        srcset: present.map((width) => `/${base}-${String(width)}.webp ${String(width)}w`).join(', '),
    };
};

// The 1600 file is required for WebP: CSS and the preload both name it.
export const detectHeroImage = (directory: string): 'svg' | 'webp' | 'webp2x' | null => {
    const hero = detectImage(directory, 'hero', [1600, 2560]);
    if (!hero) return null;
    if (!hero.srcset) return 'svg';
    if (!hero.srcset.includes('-1600.webp')) return null;
    return hero.srcset.includes('-2560.webp') ? 'webp2x' : 'webp';
};
