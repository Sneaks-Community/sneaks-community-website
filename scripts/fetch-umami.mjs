// Downloads Umami's tracker and recorder into public/a/ from the image pinned in the Dockerfile. Only the
// image layer holding them is fetched, and every step is checked against the digest that names it.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const target = path.join(root, 'public', 'a');
const stamp = path.join(target, '.image');

/** @returns the bytes, once they hash to `digest`. */
export const verified = (bytes, digest) => {
    const actual = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== digest) throw new Error(`download does not match its digest: expected ${digest}, got ${actual}`);
    return bytes;
};

const fetchUmami = async () => {
    const pin = /^FROM (ghcr\.io\/(\S+?):\S+@(sha256:[\da-f]{64})) AS umami$/m.exec(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'));
    if (!pin) throw new Error('Dockerfile: no digest-pinned "FROM ghcr.io/... AS umami" line');
    const [, image, repository, digest] = pin;
    if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === image) return;

    const request = async (url, headers) => {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`${url}: HTTP ${String(res.status)}`);
        return Buffer.from(await res.arrayBuffer());
    };
    const { token } = JSON.parse(await request(`https://ghcr.io/token?scope=repository:${repository}:pull`));
    const get = async (kind, name) => verified(await request(`https://ghcr.io/v2/${repository}/${kind}/${name}`, {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json',
    }), name);

    // The scripts are the same on every platform, so the first one will do.
    const index = JSON.parse(await get('manifests', digest));
    const manifest = JSON.parse(await get('manifests', index.manifests[0].digest));
    const { history } = JSON.parse(await get('blobs', manifest.config.digest));
    const layer = manifest.layers[history.filter((step) => !step.empty_layer).findIndex((step) => step.created_by.includes('/app/public ./public'))];
    if (!layer) throw new Error(`${image}: no layer copies /app/public`);
    const files = ['script.js', 'recorder.js'];
    execFileSync('tar', ['-xzof', '-', '-C', target, '--strip-components=2', ...files.map((file) => `app/public/${file}`)], { input: await get('blobs', layer.digest) });
    fs.writeFileSync(stamp, image);
};

if (import.meta.main) await fetchUmami();
