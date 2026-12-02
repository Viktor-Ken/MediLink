import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

// A thin wrapper around any S3-compatible object store, selected entirely by
// env vars so the same code runs against real AWS S3, Cloudflare R2,
// Backblaze B2, Supabase Storage's S3-compatible endpoint, or a self-hosted
// MinIO — the same "swap the provider via env, not code" pattern already
// used for Postgres (see PGSSLMODE/DATABASE_URL in db.js).
//
// Files are never written to local disk by this app: callers hand this
// module an in-memory buffer and get back a stream, so a deployment can run
// multiple stateless server processes without a shared filesystem.

function isConfigured() {
  return Boolean(
    process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY,
  );
}

let cachedClient = null;

function client() {
  if (cachedClient) return cachedClient;
  cachedClient = new S3Client({
    region: process.env.S3_REGION || 'us-east-1',
    // Leave unset for real AWS S3; set for R2/B2/MinIO/etc.
    endpoint: process.env.S3_ENDPOINT || undefined,
    // MinIO and several S3-compatible providers need path-style addressing
    // instead of virtual-hosted-style bucket subdomains.
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === '1',
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    },
  });
  return cachedClient;
}

export function storageConfigured() {
  return isConfigured();
}

export async function putObject(key, body, contentType) {
  await client().send(
    new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

/** Returns a readable stream of the object's bytes. */
export async function getObjectStream(key) {
  const out = await client().send(
    new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }),
  );
  return out.Body;
}

export async function deleteObject(key) {
  await client().send(
    new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }),
  );
}

// Exposed for tests that need to reset the cached client after changing env
// vars (e.g. pointing at a different test container between test files).
export function resetStorageClientForTests() {
  cachedClient = null;
}
