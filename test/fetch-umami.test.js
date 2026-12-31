// The build's Umami download (scripts/fetch-umami.mjs), against a local server: no network.
/* eslint-disable security/detect-non-literal-fs-filename -- own temp dir */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { download, downloadVerified, isCurrent, markCurrent } from '../scripts/fetch-umami.mjs';

test('a download that does not match its pinned digest is refused', async () => {
    const digest = `sha256:${crypto.createHash('sha256').update('expected').digest('hex')}`;
    const server = http.createServer((req, res) => { res.end(req.url === '/expected' ? 'expected' : 'tampered'); });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${String(server.address().port)}`;
    try {
        assert.equal((await downloadVerified(`${base}/expected`, {}, digest)).toString(), 'expected');
        await assert.rejects(downloadVerified(`${base}/tampered`, {}, digest), /does not match/);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('brief failures are retried, real errors are not', async () => {
    // Each path answers its statuses in turn, then keeps repeating the last; 0 drops the connection.
    const replies = { '/flaky': [503, 0, 200], '/busy': [429, 200], '/down': [503], '/missing': [404] };
    const hits = {};
    const server = http.createServer((req, res) => {
        const hit = hits[req.url] = (hits[req.url] ?? 0) + 1;
        const status = replies[req.url][Math.min(hit, replies[req.url].length) - 1];
        if (status === 0) { req.socket.destroy(); return; }
        res.statusCode = status;
        res.end('body');
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${String(server.address().port)}`;
    try {
        assert.equal((await download(`${base}/flaky`, {}, 1)).toString(), 'body');
        assert.equal((await download(`${base}/busy`, {}, 1)).toString(), 'body');
        await assert.rejects(download(`${base}/down`, {}, 1), /HTTP 503/);
        await assert.rejects(download(`${base}/missing`, {}, 1), /HTTP 404/);
        assert.deepEqual(hits, { '/flaky': 3, '/busy': 2, '/down': 3, '/missing': 1 });
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('a changed pin, or an edited or missing script, means downloading again', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'snksrv-umami-'));
    const tracker = path.join(directory, 'script.js');
    const write = () => {
        fs.writeFileSync(tracker, 'tracker');
        fs.writeFileSync(path.join(directory, 'recorder.js'), 'recorder');
    };
    try {
        assert.equal(isCurrent(directory, 'image@1'), false, 'an empty directory passed');
        write();
        assert.equal(isCurrent(directory, 'image@1'), false, 'unrecorded scripts passed');
        markCurrent(directory, 'image@1');
        assert.equal(isCurrent(directory, 'image@1'), true);
        assert.equal(isCurrent(directory, 'image@2'), false, 'a new pin was ignored');
        fs.appendFileSync(tracker, ' edited');
        assert.equal(isCurrent(directory, 'image@1'), false, 'an edited script passed');
        write();
        assert.equal(isCurrent(directory, 'image@1'), true);
        fs.rmSync(tracker);
        assert.equal(isCurrent(directory, 'image@1'), false, 'a missing script passed');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
