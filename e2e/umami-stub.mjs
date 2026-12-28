// Stands in for Umami during the browser tests: records each event the site forwards, which the specs
// read back (and clear) at /__requests.
import http from 'node:http';

import { UMAMI_PORT } from './site.mjs';

let forwarded = [];

http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => { chunks.push(chunk); });
    req.on('end', () => {
        if (req.url === '/__requests') {
            if (req.method === 'DELETE') { forwarded = []; }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(forwarded));
            return;
        }
        if (req.method === 'POST' && req.url === '/api/send') {
            forwarded.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ cache: 'e30.e30.stub' }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
}).listen(UMAMI_PORT, '127.0.0.1');
