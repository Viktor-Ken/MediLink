/**
 * Integration test for investigation result attachments: exercises the real
 * upload/download/delete flow against a running server and a real
 * S3-compatible object store. Not a mock of this app's own code: every check
 * below is a live HTTP round trip through the real server and real
 * @aws-sdk/client-s3 calls, and the download checks compare actual returned
 * bytes, not just status codes.
 *
 * Local-only, like tests/whole-smoke.mjs: it logs in as the seeded demo
 * accounts, which only succeeds against a server running with a real,
 * unlocked license (server/license.txt or LICENSE_TOKEN — see
 * server/src/license.js). It is NOT run in CI: that job's server always runs
 * license-locked on purpose (see SECURITY-TESTING.md, "Authenticated
 * scanning"), so every login here would 403 there regardless of what else is
 * wired up. Run this locally, with your own license in place, before merging
 * a change to the attachments feature.
 *
 * Before running, start something S3-compatible and point the server at it
 * via the S3_* env vars (see server/.env.example) — real S3/R2/B2/MinIO, or
 * for a quick local check with no cloud credentials, the tiny stand-in
 * server in fake-s3-server.mjs (`node tests/fake-s3-server.mjs`, then
 * S3_ENDPOINT=http://127.0.0.1:9000 S3_FORCE_PATH_STYLE=1`).
 *
 * Run: node investigation-attachments.mjs [baseUrl]
 */
const BASE = (process.argv[2] || 'http://127.0.0.1:4000') + '/api';
let pass = 0, fail = 0;
const results = [];

function check(label, ok, detail) {
  if (ok) { pass++; results.push(`PASS  ${label}`); }
  else { fail++; results.push(`FAIL  ${label}  ${detail || ''}`); }
}

async function login(path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, token: j.token };
}

async function getJson(path, token) {
  const r = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

async function del(path, token) {
  const r = await fetch(`${BASE}${path}`, { method: 'DELETE', headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: r.status };
}

async function upload(path, token, filename, mimeHintIgnored, bytes) {
  const form = new FormData();
  form.append('file', new Blob([bytes]), filename);
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}

async function download(path, token) {
  const r = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const buf = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  return { status: r.status, contentType: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), buf };
}

// A real (tiny, valid) 1x1 PNG, so file-type's magic-byte sniffing genuinely
// recognizes it as image/png rather than us hand-waving the content check.
const REAL_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
  '0d0a2db40000000049454e44ae426082',
  'hex',
);

// Text wearing a .pdf extension and lying about its own mime — this is
// exactly the attack content-sniffing exists to catch, and the extension
// alone must not satisfy the server.
const FAKE_PDF = Buffer.from('this is not actually a pdf, just a renamed text file', 'utf8');

// ── logins ──────────────────────────────────────────────────────
const admin = await login('/auth/login', { username: 'admin', password: 'admin123' });
const doctor = await login('/auth/login', { username: 'dr.okafor', password: 'dr.okafor' });
const nurse = await login('/auth/login', { username: 'er.nurse', password: 'er.nurse' });
const lab = await login('/auth/login', { username: 'lab.scientist', password: 'lab.scientist' });
check('logins succeeded', [admin, doctor, nurse, lab].every((a) => a.status === 200 && a.token));
const [A, D, N, L] = [admin.token, doctor.token, nurse.token, lab.token];

// ── set up a lab order and a radiology order on patient HM-1001 ──
async function order(kind, token) {
  const r = await fetch(`${BASE}/investigations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ patientId: 'HM-1001', kind, testName: `attachment test ${kind}` }),
  });
  const j = await r.json().catch(() => ({}));
  return j.investigation;
}
const labOrder = await order('lab', D);
const radOrder = await order('radiology', D);
check('created lab order', !!labOrder?.id);
check('created radiology order', !!radOrder?.id);

// ── happy path: doctor uploads a real PNG, downloads it back byte-for-byte ──
const up1 = await upload(`/investigations/${labOrder.id}/attachments`, D, 'result.png', null, REAL_PNG);
check('doctor upload accepted', up1.status === 201, `status=${up1.status} body=${JSON.stringify(up1.body)}`);
const att1 = up1.body.attachment;
check('upload reflects sniffed content type, not extension-derived guess', att1?.content_type === 'image/png');

if (att1) {
  const dl1 = await download(`/investigations/${labOrder.id}/attachments/${att1.id}`, D);
  check('download succeeds', dl1.status === 200);
  check('downloaded bytes match uploaded bytes exactly', dl1.buf && dl1.buf.equals(REAL_PNG));
  check('download sets attachment disposition with original filename', (dl1.disposition || '').includes('attachment') && (dl1.disposition || '').includes('result.png'));
}

// ── content sniffing rejects a mislabeled file ──
const up2 = await upload(`/investigations/${labOrder.id}/attachments`, D, 'result.pdf', null, FAKE_PDF);
check('fake-PDF text file rejected by content sniffing', up2.status === 415, `status=${up2.status}`);

// ── size limit ──
// Server default is 15MB; force a small limit for this run via env so the
// test doesn't need to push a real 15MB+ payload (set ATTACHMENT_MAX_BYTES
// before starting the server in CI — see workflow).
const maxBytes = Number(process.env.ATTACHMENT_MAX_BYTES || 15 * 1024 * 1024);
const oversized = Buffer.concat([REAL_PNG, Buffer.alloc(maxBytes)]);
const up3 = await upload(`/investigations/${labOrder.id}/attachments`, D, 'big.png', null, oversized);
check('oversized upload rejected (413)', up3.status === 413, `status=${up3.status}`);

// ── RBAC ──
const upNurse = await upload(`/investigations/${labOrder.id}/attachments`, N, 'x.png', null, REAL_PNG);
check('nurse cannot upload attachments', upNurse.status === 403, `status=${upNurse.status}`);

const upLabOnRad = await upload(`/investigations/${radOrder.id}/attachments`, L, 'x.png', null, REAL_PNG);
check('lab scientist cannot attach to a radiology order', upLabOnRad.status === 403, `status=${upLabOnRad.status}`);

const upLabOnLab = await upload(`/investigations/${labOrder.id}/attachments`, L, 'x.png', null, REAL_PNG);
check('lab scientist can attach to a lab order', upLabOnLab.status === 201, `status=${upLabOnLab.status}`);

const listReception = await getJson(`/investigations/${labOrder.id}/attachments`, A);
check('admin can list attachments', listReception.status === 200 && Array.isArray(listReception.body.attachments));
check('list only shows the uploads that actually succeeded (2)', listReception.body.attachments?.length === 2, `n=${listReception.body.attachments?.length}`);

if (upLabOnLab.body.attachment) {
  const delByLab = await del(`/investigations/${labOrder.id}/attachments/${upLabOnLab.body.attachment.id}`, L);
  check('lab scientist cannot delete an attachment', delByLab.status === 403, `status=${delByLab.status}`);

  const delByDoctor = await del(`/investigations/${labOrder.id}/attachments/${upLabOnLab.body.attachment.id}`, D);
  check('doctor can delete an attachment', delByDoctor.status === 204, `status=${delByDoctor.status}`);

  const dlAfterDelete = await download(`/investigations/${labOrder.id}/attachments/${upLabOnLab.body.attachment.id}`, D);
  check('deleted attachment is actually gone (404), not just unlisted', dlAfterDelete.status === 404, `status=${dlAfterDelete.status}`);
}

// ── patient portal: own records only ──
const portalOwn = await login('/auth/patient-login', { patientNo: 'HM-1001', pin: '1234' });
const portalOther = await login('/auth/patient-login', { patientNo: 'HM-1002', pin: '1234' });
check('portal logins succeeded', portalOwn.status === 200 && portalOther.status === 200);

if (att1) {
  const ownList = await getJson(`/portal/investigations/${labOrder.id}/attachments`, portalOwn.token);
  check('patient can list their own investigation attachments', ownList.status === 200 && ownList.body.attachments?.some((a) => a.id === att1.id));

  const ownDownload = await download(`/portal/investigations/${labOrder.id}/attachments/${att1.id}`, portalOwn.token);
  check('patient can download their own attachment, bytes match', ownDownload.status === 200 && ownDownload.buf?.equals(REAL_PNG));

  const otherList = await getJson(`/portal/investigations/${labOrder.id}/attachments`, portalOther.token);
  check('a different patient cannot list this investigation\'s attachments', otherList.status === 404, `status=${otherList.status}`);

  const otherDownload = await download(`/portal/investigations/${labOrder.id}/attachments/${att1.id}`, portalOther.token);
  check('a different patient cannot download this attachment', otherDownload.status === 404, `status=${otherDownload.status}`);
}

console.log(results.join('\n'));
console.log(`\n===== INVESTIGATION ATTACHMENTS: ${pass} passed, ${fail} failed, ${pass + fail} total =====`);
process.exit(fail ? 1 : 0);
