// Minimal static file server for the e2e tests (no file watching, no dependencies).
// The tree is served at / and, as GitHub Pages does, under /paletta/ (the service worker's scope).
// Test hook: GET /__bump-sw changes the bytes of sw.js, as a deploy would, so an update can be tested.
// An MQTT-over-WebSocket broker answers at /mqtt on the same origin (collab meetings, rendezvous.js).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { attachMqttBroker } from './mqtt-broker.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.argv[2] || 4173);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json',
                '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

let bump = 0;

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel === '/__bump-sw') { bump++; res.writeHead(204); res.end(); return; }
  if (rel.startsWith('/paletta/')) rel = rel.slice('/paletta'.length);
  const file = path.join(ROOT, rel.endsWith('/') ? rel + 'index.html' : rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    if (bump && path.basename(file) === 'sw.js' && path.dirname(file) === ROOT) data = Buffer.concat([data, Buffer.from(`\n// bump ${bump}\n`)]);
    res.end(data);
  });
});
attachMqttBroker(server, '/mqtt');
server.listen(PORT, '127.0.0.1');
