import { Router } from 'express';
import multer from 'multer';
import { fileTypeFromBuffer } from 'file-type';
import { randomUUID } from 'node:crypto';
import pool from '../db.js';
import { requireAuth, requireRole } from '../auth.js';
import { emitEvent } from '../events.js';
import { isUuid } from '../util.js';
import { LRU } from '../lru.js';
import { storageConfigured, putObject, getObjectStream, deleteObject } from '../storage.js';

const router = Router();
router.use(requireAuth);

// --- Result attachments (scans/PDFs/images attached to a lab or radiology
// order) --------------------------------------------------------------
//
// Security measures, in order of the list this was built against:
//  1. Content is sniffed from the actual bytes (file-type reads magic
//     numbers), never trusted from the filename or the client's declared
//     Content-Type — a renamed executable is caught here, not by extension.
//  2. Size is capped by multer before the body is ever fully buffered.
//  3. The stored object key is a fresh random UUID + the *sniffed* extension
//     — never the uploader's filename, which is kept only as a display label
//     in the database.
//  4. Bytes live in S3-compatible object storage (server/src/storage.js), not
//     on local disk, so the app can run as multiple stateless processes.
// Plus: downloads are proxied through this same role-checked API rather than
// a direct bucket link, every upload/view/delete is audited like consents
// already are, uploads are per-staff rate-limited, and each investigation is
// capped at a fixed number of attachments.

const ATTACHMENT_ALLOWED_TYPES = new Map([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);
const ATTACHMENT_MAX_BYTES = Number(process.env.ATTACHMENT_MAX_BYTES) || 15 * 1024 * 1024;
const ATTACHMENT_MAX_PER_INVESTIGATION = Number(process.env.ATTACHMENT_MAX_PER_INVESTIGATION) || 10;
const ATTACHMENT_UPLOAD_WINDOW_MS = 60_000;
const ATTACHMENT_UPLOAD_MAX_PER_WINDOW = Number(process.env.ATTACHMENT_UPLOAD_RATE_LIMIT ?? 20);
const attachmentUploadHits = new LRU({
  max: Math.max(1, Number(process.env.RATE_LIMIT_KEYS) || 10_000),
  ttlMs: ATTACHMENT_UPLOAD_WINDOW_MS,
});

function attachmentUploadRateLimit(req, res, next) {
  const key = req.staff?.id || req.ip || 'unknown';
  const rec = attachmentUploadHits.get(key);
  if (!rec) {
    attachmentUploadHits.set(key, { count: 1 });
    return next();
  }
  rec.count++;
  if (rec.count > ATTACHMENT_UPLOAD_MAX_PER_WINDOW) {
    return res.status(429).json({ error: 'Too many uploads, please slow down' });
  }
  next();
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: ATTACHMENT_MAX_BYTES, files: 1 },
}).single('file');

function runUpload(req, res) {
  return new Promise((resolve, reject) => {
    uploadMiddleware(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

// lab_scientist may only touch lab-kind orders — the same rule already
// applied to entering a result.
async function loadInvestigationForAttachment(id, staff) {
  if (!isUuid(id)) return { error: [404, 'Order not found'] };
  const { rows } = await pool.query(
    'SELECT id, patient_id, kind, department_id FROM investigations WHERE id = $1',
    [id],
  );
  const inv = rows[0];
  if (!inv) return { error: [404, 'Order not found'] };
  if (staff.role === 'lab_scientist' && inv.kind !== 'lab') {
    return { error: [403, 'Lab scientists can only access lab orders'] };
  }
  return { inv };
}

router.post(
  '/:id/attachments',
  requireRole('doctor', 'lab_scientist'),
  attachmentUploadRateLimit,
  async (req, res, next) => {
    try {
      if (!storageConfigured()) {
        return res.status(503).json({ error: 'Attachments are not configured on this server' });
      }
      const { error, inv } = await loadInvestigationForAttachment(req.params.id, req.staff);
      if (error) return res.status(error[0]).json({ error: error[1] });

      try {
        await runUpload(req, res);
      } catch (err) {
        if (err?.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            error: `File exceeds the ${Math.floor(ATTACHMENT_MAX_BYTES / (1024 * 1024))}MB limit`,
          });
        }
        return res.status(400).json({ error: 'Invalid upload' });
      }
      if (!req.file) return res.status(400).json({ error: 'No file provided' });

      const { rows: countRows } = await pool.query(
        'SELECT count(*)::int AS n FROM investigation_attachments WHERE investigation_id = $1',
        [inv.id],
      );
      if (countRows[0].n >= ATTACHMENT_MAX_PER_INVESTIGATION) {
        return res.status(409).json({
          error: `This order already has the maximum of ${ATTACHMENT_MAX_PER_INVESTIGATION} attachments`,
        });
      }

      const detected = await fileTypeFromBuffer(req.file.buffer);
      const ext = detected && ATTACHMENT_ALLOWED_TYPES.get(detected.mime);
      if (!ext) {
        return res.status(415).json({
          error: 'Unsupported file type. Allowed: PDF, JPEG, PNG, WEBP.',
        });
      }

      const objectKey = `investigations/${inv.id}/${randomUUID()}.${ext}`;
      await putObject(objectKey, req.file.buffer, detected.mime);

      const originalFilename = String(req.file.originalname || 'file').slice(0, 255);
      const { rows } = await pool.query(
        `INSERT INTO investigation_attachments
           (investigation_id, object_key, original_filename, content_type, size_bytes, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, original_filename, content_type, size_bytes, created_at`,
        [inv.id, objectKey, originalFilename, detected.mime, req.file.buffer.length, req.staff.id],
      );
      const attachment = rows[0];

      await emitEvent({
        patientId: inv.patient_id,
        staffId: req.staff.id,
        departmentId: req.staff.department_id,
        kind: 'investigation_attachment_added',
        data: { investigationId: inv.id, filename: originalFilename },
      });

      res.status(201).json({ attachment });
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  '/:id/attachments',
  requireRole('admin', 'doctor', 'nurse', 'lab_scientist'),
  async (req, res, next) => {
    try {
      const { error, inv } = await loadInvestigationForAttachment(req.params.id, req.staff);
      if (error) return res.status(error[0]).json({ error: error[1] });
      const { rows } = await pool.query(
        `SELECT id, original_filename, content_type, size_bytes, created_at
         FROM investigation_attachments WHERE investigation_id = $1 ORDER BY created_at DESC`,
        [inv.id],
      );
      res.json({ attachments: rows });
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  '/:id/attachments/:attachmentId',
  requireRole('admin', 'doctor', 'nurse', 'lab_scientist'),
  async (req, res, next) => {
    try {
      if (!storageConfigured()) {
        return res.status(503).json({ error: 'Attachments are not configured on this server' });
      }
      const { error, inv } = await loadInvestigationForAttachment(req.params.id, req.staff);
      if (error) return res.status(error[0]).json({ error: error[1] });
      if (!isUuid(req.params.attachmentId)) return res.status(404).json({ error: 'Attachment not found' });
      const { rows } = await pool.query(
        `SELECT object_key, original_filename, content_type
         FROM investigation_attachments WHERE id = $1 AND investigation_id = $2`,
        [req.params.attachmentId, inv.id],
      );
      const attachment = rows[0];
      if (!attachment) return res.status(404).json({ error: 'Attachment not found' });

      const stream = await getObjectStream(attachment.object_key);
      res.setHeader('Content-Type', attachment.content_type);
      const safeName = attachment.original_filename.replace(/[^\w.\- ]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      await emitEvent({
        patientId: inv.patient_id,
        staffId: req.staff.id,
        departmentId: req.staff.department_id,
        kind: 'investigation_attachment_viewed',
        data: { investigationId: inv.id, filename: attachment.original_filename },
      });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  '/:id/attachments/:attachmentId',
  requireRole('doctor'),
  async (req, res, next) => {
    try {
      if (!storageConfigured()) {
        return res.status(503).json({ error: 'Attachments are not configured on this server' });
      }
      const { error, inv } = await loadInvestigationForAttachment(req.params.id, req.staff);
      if (error) return res.status(error[0]).json({ error: error[1] });
      if (!isUuid(req.params.attachmentId)) return res.status(404).json({ error: 'Attachment not found' });
      const { rows } = await pool.query(
        `SELECT object_key, original_filename FROM investigation_attachments
         WHERE id = $1 AND investigation_id = $2`,
        [req.params.attachmentId, inv.id],
      );
      const attachment = rows[0];
      if (!attachment) return res.status(404).json({ error: 'Attachment not found' });

      // Delete the object first; only drop the DB row once that succeeds, so
      // a storage-side failure never leaves a row pointing at nothing (it's
      // simply retryable instead).
      await deleteObject(attachment.object_key);
      await pool.query('DELETE FROM investigation_attachments WHERE id = $1', [req.params.attachmentId]);

      await emitEvent({
        patientId: inv.patient_id,
        staffId: req.staff.id,
        departmentId: req.staff.department_id,
        kind: 'investigation_attachment_deleted',
        data: { investigationId: inv.id, filename: attachment.original_filename },
      });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

router.get('/', requireRole('admin', 'doctor', 'nurse', 'lab_scientist'), async (req, res, next) => {
  try {
    const { patientId, kind, status } = req.query;
    const clauses = [];
    const params = [];
    if (patientId) {
      params.push(patientId);
      clauses.push(`(p.id::text = $${params.length} OR p.patient_no = $${params.length})`);
    }
    if (kind) {
      params.push(kind);
      clauses.push(`i.kind = $${params.length}`);
    }
    if (status) {
      params.push(status);
      clauses.push(`i.status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT i.id, i.kind, i.test_name, i.clinical_note, i.status, i.result_json,
              i.created_at, i.resulted_at,
              p.id AS patient_id, p.patient_no, p.first_name, p.last_name,
              d.name AS department_name,
              s.full_name AS ordered_by_name, r.full_name AS resulted_by_name
       FROM investigations i
       JOIN patients p ON p.id = i.patient_id
       LEFT JOIN departments d ON d.id = i.department_id
       LEFT JOIN staff s ON s.id = i.ordered_by
       LEFT JOIN staff r ON r.id = i.resulted_by
       ${where}
       ORDER BY i.created_at DESC LIMIT 200`,
      params,
    );
    res.json({ investigations: rows });
  } catch (err) {
    next(err);
  }
});

async function findDeptByCode(code) {
  const { rows } = await pool.query('SELECT id FROM departments WHERE code = $1', [code]);
  return rows[0]?.id || null;
}

router.post('/', requireRole('doctor'), async (req, res, next) => {
  try {
    const { patientId, kind, testName, clinicalNote } = req.body || {};
    if (!patientId || !kind || !testName) {
      return res.status(400).json({ error: 'patientId, kind and testName are required' });
    }
    if (!['lab', 'radiology'].includes(kind)) {
      return res.status(400).json({ error: 'kind must be "lab" or "radiology"' });
    }
    const { rows: patients } = await pool.query(
      'SELECT id, patient_no, first_name, last_name FROM patients WHERE id::text = $1 OR patient_no = $1',
      [patientId],
    );
    if (!patients[0]) return res.status(404).json({ error: 'Patient not found' });
    const patient = patients[0];

    const { rows } = await pool.query(
      `INSERT INTO investigations (patient_id, department_id, kind, test_name, clinical_note, ordered_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, kind, test_name, status, created_at`,
      [patient.id, req.staff.department_id, kind, testName.trim(), clinicalNote?.trim() || null, req.staff.id],
    );
    const investigation = rows[0];

    await emitEvent({
      patientId: patient.id,
      staffId: req.staff.id,
      departmentId: req.staff.department_id,
      kind: 'investigation_ordered',
      data: { type: kind, test: testName.trim(), note: clinicalNote },
    });

    const targetCode = kind === 'radiology' ? 'RAD' : 'MLS';
    const targetDeptId = await findDeptByCode(targetCode);
    if (targetDeptId) {
      await pool.query(
        `INSERT INTO tasks (department_id, title, details, kind, ref_type, ref_id, created_by)
         VALUES ($1, $2, $3, 'investigation', 'investigation', $4, $5)`,
        [
          targetDeptId,
          `${kind === 'radiology' ? 'Radiology' : 'Lab'} order: ${patient.patient_no} ${patient.first_name} ${patient.last_name}`,
          `${testName.trim()}${clinicalNote ? ` — ${clinicalNote}` : ''}`,
          investigation.id,
          req.staff.id,
        ],
      );
    }

    res.status(201).json({ investigation });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/result', requireRole('doctor', 'lab_scientist'), async (req, res, next) => {
  try {
    const { result } = req.body || {};
    if (!result) return res.status(400).json({ error: 'result is required' });
    if (req.staff.role === 'lab_scientist') {
      const { rows: kindRows } = await pool.query(
        'SELECT kind FROM investigations WHERE id = $1',
        [req.params.id],
      );
      if (!kindRows[0]) return res.status(404).json({ error: 'Order not found' });
      if (kindRows[0].kind !== 'lab') {
        return res.status(403).json({ error: 'Lab scientists can only result lab tests' });
      }
    }
    const { rows } = await pool.query(
      `UPDATE investigations SET status = 'resulted', result_json = $1, resulted_by = $2, resulted_at = now()
       WHERE id = $3 AND status IN ('ordered', 'in_progress')
       RETURNING id, status, patient_id, kind, test_name`,
      [JSON.stringify({ text: String(result) }), req.staff.id, req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Order not found or not awaiting result' });
    const inv = rows[0];
    await pool.query(
      `UPDATE tasks SET status = 'done', done_at = now()
       WHERE ref_type = 'investigation' AND ref_id = $1 AND status = 'open'`,
      [inv.id],
    );
    await emitEvent({
      patientId: inv.patient_id,
      staffId: req.staff.id,
      departmentId: req.staff.department_id,
      kind: 'investigation_resulted',
      data: { type: inv.kind, test: inv.test_name, result: String(result) },
    });
    res.json({ investigation: inv });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/cancel', requireRole('doctor'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `UPDATE investigations SET status = 'cancelled'
       WHERE id = $1 AND status IN ('ordered', 'in_progress')
       RETURNING id, status, patient_id`,
      [req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Order not found or already resolved' });
    const inv = rows[0];
    await pool.query(
      `UPDATE tasks SET status = 'done', done_at = now()
       WHERE ref_type = 'investigation' AND ref_id = $1 AND status = 'open'`,
      [inv.id],
    );
    res.json({ investigation: inv });
  } catch (err) {
    next(err);
  }
});

export default router;