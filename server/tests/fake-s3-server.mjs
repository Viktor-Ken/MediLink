/**
 * A deliberately tiny stand-in for an S3-compatible object store, used only
 * by the CI integration test (investigation-attachments.mjs). No real cloud
 * provider is reachable from there, and three attempts to use a real
 * third-party S3-emulator Docker image (bitnami/minio, minio/minio,
 * localstack/localstack) each failed in CI for reasons outside this repo's
 * control (a delisted Docker Hub tag, then a pull-denied Docker Hub tag,
 * then a license gate added to LocalStack's "latest" image after this was
 * written) — see the workflow file's history for exactly what each one did.
 *
 * This has zero dependencies (plain node:http) specifically so it can be
 * run and verified right where this was written, with nothing more than the
 * Node that's already here — no Docker, no registry, no external service.
 * It implements exactly the three S3 operations server/src/storage.js uses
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
