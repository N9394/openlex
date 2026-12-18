const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-secret-uploads';
process.env.NODE_ENV = 'test';

const uploadsRoute = require('../routes/uploads');

function sign(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

test('GET /uploads/:filename denies unauthenticated and cross-user access', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-test-'));
  const uploadsDir = path.join(tmp, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filename = '1700000000000_test.pdf';
  const filePath = path.join(uploadsDir, filename);
  fs.writeFileSync(filePath, '%PDF-1.4 test');

  // Point route at temp uploads dir by monkey-patching path resolution via a symlink-like approach:
  // Instead, we create a fake app and mount route; route resolves ../../uploads relative to itself.
  // Easier: create the file at the location the route expects.
  // Route uses path.resolve(__dirname, '../../uploads') => desktop/server/uploads
  const realUploads = path.resolve(__dirname, '../../uploads');
  fs.mkdirSync(realUploads, { recursive: true });
  const realFile = path.join(realUploads, filename);
  fs.writeFileSync(realFile, '%PDF-1.4 test');

  const userA = 'user-a';
  const userB = 'user-b';

  // mock prisma: only userA owns the file
  uploadsRoute._setPrisma({
    document: {
      findFirst: async ({ where }) => {
        if (where.userId === userA && where.filepath && where.filepath.endsWith && filename.endsWith(where.filepath.endsWith)) {
          return { id: 'doc-1' };
        }
        return null;
      },
    },
  });

  const app = express();
  app.use('/uploads', uploadsRoute.default);

  await t.test('unauthenticated GET is denied', async () => {
    const res = await request(app).get(`/uploads/${filename}`);
    assert.equal(res.status, 401);
  });

  await t.test('cross-user GET is denied', async () => {
    const res = await request(app)
      .get(`/uploads/${filename}`)
      .set('Authorization', `Bearer ${sign(userB)}`);
    assert.equal(res.status, 404);
  });

  await t.test('owner GET is allowed', async () => {
    const res = await request(app)
      .get(`/uploads/${filename}`)
      .set('Authorization', `Bearer ${sign(userA)}`);
    assert.equal(res.status, 200);
  });

  // cleanup
  try { fs.unlinkSync(realFile); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});
