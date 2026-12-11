import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

// Isolate the existing monolithic routes without starting the server or a database.
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf('// CARTES GRISES');
const end = server.indexOf('// ÉCHÉANCIER', start);
assert.ok(start >= 0 && end > start);

function harness(existing = null) {
  const handlers = new Map();
  const state = { vehicleCarteGrise: [] };
  let saved = existing;
  let writes = 0;
  const app = Object.fromEntries(['get', 'post', 'put'].map(method => [
    method, (paths, ...callbacks) => paths.forEach(path => handlers.set(`${method} ${path}`, callbacks.at(-1)))
  ]));
  const prisma = {
    vehicleCessionCertificate: {
      findUnique: async () => saved,
      upsert: async ({ create, update }) => {
        writes += 1;
        saved = saved ? { ...saved, ...update } : create;
        return saved;
      }
    }
  };
  vm.runInNewContext(server.slice(start, end), {
    app, prisma, state, requireAuth() {}, uid: () => 'test-id', debouncedSave() {}, console
  });
  return {
    state,
    writes: () => writes,
    request: async (method, endpoint, body = {}) => {
      let status = 200;
      let payload;
      const res = {
        status(code) { status = code; return this; },
        json(data) { payload = data; return this; }
      };
      await handlers.get(`${method} /vehicles/:parc/${endpoint}`)({ params: { parc: 'TEST' }, body }, res);
      return { status, payload };
    }
  };
}

test('both registration PDFs are saved together and legacy single-file imports still work', async () => {
  const api = harness();
  const result = await api.request('post', 'cg', { oldCGPath: 'old-pdf', newCGPath: 'new-pdf' });
  assert.equal(result.status, 200);
  assert.equal(result.payload.oldCGPath, 'old-pdf');
  assert.equal(result.payload.newCGPath, 'new-pdf');
  const updated = await api.request('post', 'cg', { type: 'old', documentPath: 'replacement' });
  assert.equal(updated.payload.oldCGPath, 'replacement');
  assert.equal(updated.payload.newCGPath, 'new-pdf');
  assert.equal((await api.request('post', 'cg', { newCGPath: '' })).status, 400);
});

test('cession import accepts the current and legacy field names and rejects missing PDFs', async () => {
  for (const field of ['certificatePath', 'certificatPath']) {
    const api = harness();
    const result = await api.request('post', 'certificat-cession', { [field]: 'pdf-content' });
    assert.equal(result.status, 200);
    assert.equal(result.payload.certificatePath, 'pdf-content');
    assert.equal(result.payload.imported, true);
  }
  const api = harness();
  assert.equal((await api.request('post', 'certificat-cession', {})).status, 400);
  assert.equal(api.writes(), 0);
});

test('a previous empty cession import can be repaired, while a genuine import remains protected', async () => {
  const api = harness({ parc: 'TEST', imported: true, certificatePath: null });
  assert.equal((await api.request('get', 'certificat-cession')).payload.imported, false);
  assert.equal((await api.request('post', 'certificat-cession', { certificatePath: 'pdf' })).status, 200);
  assert.equal((await api.request('get', 'certificat-cession')).payload.imported, true);
  assert.equal((await api.request('post', 'certificat-cession', { certificatePath: 'other' })).status, 400);
  assert.equal(api.writes(), 1);
});
