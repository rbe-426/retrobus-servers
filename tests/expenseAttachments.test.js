import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import {
  ExpenseAttachmentError, storeExpenseAttachment, loadExpenseAttachment, sendExpenseAttachment,
} from '../src/lib/expenseAttachments.js';

const pdf = Buffer.from('%PDF-1.4\nexpense-test\n%%EOF');
const upload = () => ({ originalname: 'reçu.pdf', buffer: Buffer.from(pdf), mimetype: 'application/pdf' });

function database() {
  const reports = new Map();
  const files = new Map();
  const fail = { file: false, update: false };
  const db = {
    $executeRaw: async (_sql, id, kind, fileName, mimeType, data) => {
      if (fail.file) throw new Error('Storage unavailable');
      const key = `${id}:${kind}`;
      if (files.has(key)) return 0;
      files.set(key, { fileName, mimeType, data: Buffer.from(data) });
      return 1;
    },
    $queryRaw: async (_sql, id, kind) => {
      const row = files.get(`${id}:${kind}`);
      return row ? [{ ...row, data: Buffer.from(row.data) }] : [];
    },
    finance_expense_reports: {
      create: async ({ data }) => { reports.set(data.id, { ...data }); return { ...data }; },
      findUnique: async ({ where }) => reports.get(where.id) || null,
      update: async ({ where, data }) => {
        if (fail.update) throw new Error('Update unavailable');
        const row = { ...reports.get(where.id), ...data };
        reports.set(where.id, row);
        return row;
      },
    },
    members: { findUnique: async () => null },
    $transaction: async callback => {
      const oldReports = new Map(reports);
      const oldFiles = new Map(files);
      try { return await callback(db); }
      catch (error) {
        reports.clear(); files.clear();
        oldReports.forEach((value, key) => reports.set(key, value));
        oldFiles.forEach((value, key) => files.set(key, value));
        throw error;
      }
    },
  };
  return { db, reports, files, fail };
}

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
function routes() {
  const data = database();
  const handlers = new Map();
  const state = { expenseReports: [], notifications: [] };
  const start = server.indexOf("app.get(['/finance/expense-reports/:id/attachment'");
  const end = server.indexOf("app.post(['/finance/expense-reports/:id/resubmit',", start);
  assert.ok(start > 0 && end > start);
  const noop = (_req, _res, next) => next();
  const isNdfManager = req => req.user?.role === 'TRESORIER';
  vm.runInNewContext(server.slice(start, end), {
    app: Object.fromEntries(['get', 'post'].map(method => [method, (paths, ...callbacks) => handlers.set(`${method} ${paths[1]}`, callbacks)])),
    prisma: data.db, state, pathRoot: os.tmpdir(), ensureExpenseReportColumns: async () => {},
    expenseReceiptUpload: { single: () => noop }, transferProofUpload: { single: () => noop },
    uploadLimiter: noop,
    requireAuth: (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Auth required' }),
    requireNdfManager: (req, res, next) => isNdfManager(req) ? next() : res.status(403).json({ error: 'Denied' }),
    isNdfManager, ExpenseAttachmentError, storeExpenseAttachment, loadExpenseAttachment, sendExpenseAttachment,
    uid: () => 'new-report', debouncedSave() {},
    console: { log() {}, warn() {}, error() {} },
  });
  async function request(method, suffix, { user = { id: 'owner', email: 'owner@example.test' }, file, body = {}, id = 'new-report' } = {}) {
    const result = { status: 200, headers: {} };
    const req = { user, file, body, params: { id } };
    const res = {
      status(code) { result.status = code; return this; },
      json(value) { result.body = value; return this; },
      setHeader(key, value) { result.headers[key] = value; },
      send(value) { result.body = value; return this; },
    };
    for (const callback of handlers.get(`${method} /api/finance/expense-reports${suffix}`)) {
      let next = false;
      await callback(req, res, () => { next = true; });
      if (!next) break;
    }
    return result;
  }
  return { ...data, state, request };
}

test('new receipts survive memory reset and are served as authenticated binary files', async () => {
  const api = routes();
  const result = await api.request('post', '', { file: upload(), body: { description: 'Test', amount: '25' } });
  assert.equal(result.status, 201);
  assert.equal(result.body.report.fileUrl, '/api/finance/expense-reports/new-report/attachment');
  api.state.expenseReports = [];
  const loaded = await api.request('get', '/:id/attachment');
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.body, pdf);
  assert.equal(loaded.headers['Content-Type'], 'application/pdf');
  assert.equal(loaded.headers['Cache-Control'], 'private, no-store');
  assert.equal((await api.request('get', '/:id/attachment', { user: null })).status, 401);
  assert.equal((await api.request('get', '/:id/attachment', { user: { id: 'other' } })).status, 403);
  assert.equal((await api.request('get', '/:id/attachment', { user: { role: 'TRESORIER' } })).status, 200);
});

test('failed receipt persistence rolls back the report and never reports memory-only success', async () => {
  const api = routes();
  api.fail.file = true;
  const result = await api.request('post', '', { file: upload() });
  assert.equal(result.status, 500);
  assert.equal(api.reports.size, 0);
  assert.equal(api.files.size, 0);
  assert.equal(api.state.expenseReports.length, 0);
});

test('transfer proof and paid status are committed together and restricted to managers', async () => {
  const api = routes();
  const manager = { role: 'TRESORIER', email: 'manager@example.test' };
  api.reports.set('new-report', { id: 'new-report', status: 'approved', userId: 'owner' });
  assert.equal((await api.request('post', '/:id/transfer-proof', { file: upload() })).status, 403);
  api.fail.update = true;
  assert.equal((await api.request('post', '/:id/transfer-proof', { user: manager, file: upload() })).status, 500);
  assert.equal(api.files.size, 0);
  assert.equal(api.reports.get('new-report').status, 'approved');
  api.fail.update = false;
  assert.equal((await api.request('post', '/:id/transfer-proof', { user: manager, file: upload() })).status, 200);
  assert.equal(api.reports.get('new-report').status, 'paid');
  api.state.expenseReports = [];
  assert.deepEqual((await api.request('get', '/:id/transfer-proof', { user: manager })).body, pdf);
  assert.equal((await api.request('get', '/:id/transfer-proof')).status, 403);
  assert.equal((await api.request('post', '/:id/transfer-proof', { user: manager, file: upload() })).status, 409);
});

test('legacy receipts and transfer proofs remain available after original disk files disappear', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'expense-attachment-test-'));
  try {
    const { db } = database();
    await mkdir(path.join(root, 'uploads'));
    await mkdir(path.join(root, 'private_uploads', 'ndf-transfer-proofs'), { recursive: true });
    const report = { id: 'legacy', fileUrl: 'https://old-api.example/uploads/receipt', fileName: 'reçu.pdf', transferProofStoredName: 'proof.pdf', transferProofFileName: 'proof.pdf' };
    for (const [kind, relative] of [['receipt', ['uploads', 'receipt']], ['transfer-proof', ['private_uploads', 'ndf-transfer-proofs', 'proof.pdf']]]) {
      const file = path.join(root, ...relative);
      await writeFile(file, pdf);
      assert.deepEqual((await loadExpenseAttachment(db, report, kind, root)).data, pdf);
      await rm(file);
      assert.deepEqual((await loadExpenseAttachment(db, report, kind, root)).data, pdf);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing files and unsafe legacy paths do not return substitute files; archives cannot be overwritten', async () => {
  const { db } = database();
  for (const fileUrl of ['/uploads/missing-test-file', '/uploads/..%2fsecret', 'https://other.example/private/file']) {
    assert.equal(await loadExpenseAttachment(db, { id: 'legacy', fileUrl }, 'receipt', os.tmpdir()), null);
  }
  await storeExpenseAttachment(db, 'report', 'receipt', upload());
  await assert.rejects(storeExpenseAttachment(db, 'report', 'receipt', upload()), /déjà archivée/);
  const api = routes();
  api.reports.set('new-report', { id: 'new-report', userId: 'owner', fileUrl: '/uploads/missing-test-file' });
  const result = await api.request('get', '/:id/attachment');
  assert.equal(result.status, 404);
  assert.match(result.body.error, /sauvegarde/);
});
