import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import express from 'express';
import multer from 'multer';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const formatter = source.slice(source.indexOf('const formatRetroNewsForFrontend ='), source.indexOf('// RETRO NEWS ENDPOINTS'));
const routes = source.slice(source.indexOf('const publicNewsSlug ='), source.indexOf('const retroNewsMediaStorage ='));

async function harness(t, { files = new Map(), failStorage = false } = {}) {
  const rows = [
    { id: 'a87dec5c-1e1c-41f1-8589-55b438023b30', slug: 'a87dec5c-1e1c-41f1-8589-55b438023b30', title: "RBE s'équipe d'un nouveau slogan !", published: true },
    { id: 'second', slug: 'second', title: "RBE s'équipe d'un nouveau slogan !", published: true },
    { id: 'draft', slug: 'non-publie', title: 'Brouillon', published: false },
  ];
  const errors = [];
  const matches = (row, where) => (!where.OR || where.OR.some(condition => Object.entries(condition).every(([key, value]) => row[key] === value)))
    && (where.published === undefined || row.published === where.published);
  const prisma = {
    publicNews: {
      findMany: async ({ where = {} }) => rows.filter(row => matches(row, where)).map(row => ({ ...row })),
      findUnique: async ({ where }) => rows.find(row => row.slug === where.slug) || null,
      findFirst: async ({ where }) => rows.find(row => matches(row, where)) || null,
      update: async ({ where, data }) => Object.assign(rows.find(row => row.id === where.id), data),
    },
    publicNewsMedia: {
      create: async ({ data }) => {
        if (failStorage) throw new Error('Storage unavailable');
        files.set(data.filename, { ...data, data: Buffer.from(data.data) });
        return { filename: data.filename };
      },
      findUnique: async ({ where }) => {
        if (failStorage) throw new Error('Storage unavailable');
        return files.get(where.filename) || null;
      },
    },
  };
  const app = express();
  app.use(express.json());
  vm.runInNewContext(`${formatter}\n${routes}`, {
    app, prisma, multer, path, randomUUID, Buffer,
    process: { env: {} },
    console: { error: (...args) => errors.push(args) },
    requireAuth(req, res, next) {
      if (!req.headers.authorization) return res.status(401).end();
      req.user = { id: 'test' };
      next();
    },
    requireAdmin(req, res, next) {
      if (req.headers.authorization !== 'admin') return res.status(403).end();
      next();
    },
    uploadLimiter(_req, _res, next) { next(); },
  });
  app.use((error, _req, res, _next) => {
    res.status(400).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    files, rows, errors, base,
    get: (url, options) => fetch(`${base}${url}`, options),
    upload: (bytes, type = 'image/png', name = 'image.png', authorization = 'admin') => {
      const body = new FormData();
      body.append('media', new Blob([bytes], { type }), name);
      return fetch(`${base}/api/public-news/media/upload`, {
        method: 'POST', headers: authorization ? { authorization } : {}, body,
      });
    },
  };
}

test('public responses expose title slugs, disambiguate duplicates and retain old IDs without exposing drafts', async t => {
  const api = await harness(t);
  const news = await (await api.get('/public/news')).json();
  assert.deepEqual(news.map(row => row.slug), ['rbe-s-equipe-d-un-nouveau-slogan', 'rbe-s-equipe-d-un-nouveau-slogan-2']);
  const legacy = await (await api.get(`/public/news/${news[0].id}`)).json();
  const canonical = await (await api.get(`/public/news/${news[0].slug}`)).json();
  assert.equal(legacy.slug, news[0].slug);
  assert.equal(canonical.id, news[0].id);
  for (const id of ['draft', 'non-publie', 'absent']) {
    assert.equal((await api.get(`/public/news/${id}`)).status, 404);
  }
});

test('uploaded images and documents are persisted as bytes and served after API recreation without disk files', async t => {
  const first = await harness(t);
  for (const [mime, filename, content] of [
    ['image/png', 'image.png', Buffer.from([137, 80, 78, 71, 0, 255])],
    ['application/pdf', 'notice.pdf', Buffer.from('%PDF-1.7\nDocument')],
  ]) {
    const response = await first.upload(content, mime, filename);
    assert.equal(response.status, 201);
    const { media } = await response.json();
    assert.equal(media.originalName, filename);
    assert.equal(media.type, mime === 'image/png' ? 'image' : 'file');
    assert.equal(media.size, content.length);
    assert.deepEqual(first.files.get(media.filename).data, content);
    const restarted = await harness(t, { files: first.files });
    const url = new URL(media.url).pathname;
    const downloaded = await restarted.get(url);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-type'), mime);
    assert.equal(downloaded.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), content);
    const head = await restarted.get(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(content.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }
});

test('uploads enforce authentication and supported types; missing files and storage errors are explicit', async t => {
  const api = await harness(t);
  assert.equal((await api.upload('image', 'image/png', 'a.png', '')).status, 401);
  assert.equal((await api.upload('image', 'image/png', 'a.png', 'member')).status, 403);
  assert.equal((await api.upload('<script>', 'text/html', 'a.html')).status, 400);
  const empty = await fetch(`${api.base}/api/public-news/media/upload`, {
    method: 'POST', headers: { authorization: 'admin' }, body: new FormData(),
  });
  assert.equal(empty.status, 400);
  assert.equal(api.files.size, 0);
  const missing = await api.get('/uploads/public-news/absent.png');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  const broken = await harness(t, { failStorage: true });
  assert.equal((await broken.upload('image')).status, 500);
  const download = await broken.get('/uploads/public-news/test.png');
  assert.equal(download.status, 500);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(broken.files.size, 0);
  assert.equal(broken.errors.length, 2);
});
