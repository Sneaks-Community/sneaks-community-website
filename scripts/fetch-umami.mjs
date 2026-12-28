// Downloads Umami's tracker and recorder into public/a/ from the image pinned in the Dockerfile. Only the
// image layer holding them is fetched, and every step is checked against the digest that names it.
/* eslint-disable security/detect-non-literal-fs-filename -- fixed names under public/a/ */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const target = path.join(root, 'public', 'a');
const files = ['script.js', 'recorder.js'];
const ATTEMPTS = 3;

const digestOf = (bytes) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

// The record names the image and the scripts' own digests, so an edited or missing script is noticed.
const recordOf = (directory, image) => [image, ...files.map((file) => digestOf(fs.readFileSync(path.join(directory, file))))].join('\n');
export const markCurrent = (directory, image) => { fs.writeFileSync(path.join(directory, '.image'), recordOf(directory, image)); };
export const isCurrent = (directory, image) => {
    try {
        return fs.readFileSync(path.join(directory, '.image'), 'utf8') === recordOf(directory, image);
    } catch {
        return false; // a script or the record is missing
    }
};

/** Retries dropped connections, timeouts, 429 and 5xx, waiting longer each time; other statuses fail at once. */
export const download = async (url, headers, pauseMs = 2000) => {
    for (let attempt = 1; ; attempt++) {
        let failure;
        try {
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
            if (res.ok) return Buffer.from(await res.arrayBuffer());
            failure = new Error(`${url}: HTTP ${String(res.status)}`);
            if (res.status !== 429 && res.status < 500) attempt = ATTEMPTS;
        } catch (error) {
            failure = new Error(`${url}: ${error.message}`, { cause: error });
        }
        if (attempt >= ATTEMPTS) throw failure;
        await new Promise((resolve) => setTimeout(resolve, pauseMs * attempt));
    }
};

/** @returns the downloaded bytes, once they hash to `digest`. */
export const downloadVerified = async (url, headers, digest) => {
    const bytes = await download(url, headers);
    const actual = digestOf(bytes);
    if (actual !== digest) throw new Error(`${url} does not match its digest: got ${actual}`);
    return bytes;
};

const fetchUmami = async () => {
    const pin = /^FROM (ghcr\.io\/(\S+?):\S+@(sha256:[\da-f]{64})) AS umami$/m.exec(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'));
    if (!pin) throw new Error('Dockerfile: no digest-pinned "FROM ghcr.io/... AS umami" line');
    const [, image, repository, digest] = pin;
    if (isCurrent(target, image)) return;

    const { token } = JSON.parse(await download(`https://ghcr.io/token?scope=repository:${repository}:pull`));
    const get = (kind, digestName) => downloadVerified(`https://ghcr.io/v2/${repository}/${kind}/${digestName}`, {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json',
    }, digestName);

    // The scripts are the same on every platform, so the first one will do.
    const index = JSON.parse(await get('manifests', digest));
    const manifest = JSON.parse(await get('manifests', index.manifests[0].digest));
    const { history } = JSON.parse(await get('blobs', manifest.config.digest));
    const layer = manifest.layers[history.filter((step) => !step.empty_layer).findIndex((step) => step.created_by.includes('/app/public ./public'))];
    if (!layer) throw new Error(`${image}: no layer copies /app/public`);
    execFileSync('tar', ['-xzof', '-', '-C', target, '--strip-components=2', ...files.map((file) => `app/public/${file}`)], { input: await get('blobs', layer.digest) });
    markCurrent(target, image);
};

if (import.meta.main) await fetchUmami();
