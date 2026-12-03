/**
 * A deliberately tiny stand-in for an S3-compatible object store, for local
 * use alongside tests/investigation-attachments.mjs when you don't have (or
 * don't want to use) real cloud storage credentials for a quick check. Not
 * wired into CI: the investigation-attachments test it supports is itself
 * local-only (see that file's header for why — the CI server always runs
 * with the license locked, so no authenticated request there can ever reach
 * storage.js regardless of what backend is listening).
 *
 * This has zero dependencies (plain node:http) so it needs nothing beyond
 * the Node you already have — no Docker, no registry, no account. It
 * implements exactly the three S3 operations server/src/storage.js uses
 * (PutObject, GetObject, DeleteObject) against an in-memory map, ignoring
 * bucket name and auth entirely (nothing here is or needs to be a real
 * security boundary — it only exists to give the real @aws-sdk/client-s3
 * client in the real app something real to talk HTTP to).
 *
 * Run: node fake-s3-server.mjs [port]  (default 9000)
 */
import http from 'node:http';

const PORT = Number(process.argv[2] || process.env.FAKE_S3_PORT || 9000);
const store = new Map();

const server = http.createServer((req, res) => {
  if (req.url === '/__health') {
    res.writeHead(200).end('ok');
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const key = req.url;
    if (req.method === 'PUT') {
      store.set(key, { body, contentType: req.headers['content-type'] || 'application/octet-stream' });
      res.writeHead(200, { ETag: '"fake"' }).end();
    } else if (req.method === 'GET') {
      const entry = store.get(key);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>');
        return;
      }
      res.writeHead(200, { 'Content-Type': entry.contentType, 'Content-Length': entry.body.length });
      res.end(entry.body);
    } else if (req.method === 'HEAD') {
      const entry = store.get(key);
      if (!entry) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': entry.contentType, 'Content-Length': entry.body.length }).end();
    } else if (req.method === 'DELETE') {
      store.delete(key);
      res.writeHead(204).end();
    } else {
      res.writeHead(405).end();
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake-s3-server listening on 127.0.0.1:${PORT}`);
});
