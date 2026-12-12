import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf('const museumWorkspaceSections =');
const end = server.indexOf('// Routes RétroMail', start);
assert.ok(start >= 0 && end > start);

function harness({ failCreateAt } = {}) {
  let createCount = 0;
  const records = new Map([
    ['reservation-db-id', { id: 'reservation-db-id', section: 'reservations', data: { id: 6, nom: 'Test', paiementEffectue: false } }]
  ]);
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [
    method, (path, ...callbacks) => handlers.set(`${method} ${path}`, callbacks)
  ]));
  const prisma = {
    $transaction: async callback => {
      const before = new Map(records);
      try { return await callback(prisma); }
      catch (error) {
        records.clear();
        for (const [id, record] of before) records.set(id, record);
        throw error;
      }
    },
    museumWorkspaceRecord: {
      findUnique: async ({ where }) => records.get(where.id) || null,
      findMany: async ({ where }) => [...records.values()].filter(record => record.section === where.section),
      findFirst: async ({ where }) => {
        const record = records.get(where.id);
        return record?.section === where.section ? record : null;
      },
      create: async ({ data }) => {
        if (++createCount === failCreateAt) throw new Error('Simulated copy storage failure');
        const record = { ...data, id: data.id || 'created-db-id' };
        records.set(record.id, record);
        return record;
      },
      update: async ({ where, data }) => {
        const record = { ...records.get(where.id), ...data };
        records.set(record.id, record);
        return record;
      },
      delete: async ({ where }) => records.delete(where.id)
    }
  };
  vm.runInNewContext(server.slice(start, end), { app, prisma, requireAuth(_req, _res, next) { next(); }, console });
  return {
    records,
    request: async (method, { section = 'reservations', id, data, path: routePath, body } = {}) => {
      let status = 200;
      let payload;
      const res = {
        status(code) { status = code; return this; },
        json(value) { payload = value; return this; }
      };
      const path = routePath || `/api/museum/workspace/:section${id === undefined ? '' : '/:id'}`;
      for (const callback of handlers.get(`${method} ${path}`)) {
        let continued = false;
        await callback({ params: { section, id }, body: body || { data } }, res, () => { continued = true; });
        if (!continued) break;
      }
      return { status, payload };
    }
  };
}

test('legacy reservation ID cannot hide the database ID during listing and payment confirmation', async () => {
  const api = harness();
  const listed = await api.request('get');
  const reservation = listed.payload.records[0];
  assert.equal(reservation.id, 'reservation-db-id');
  const paid = await api.request('patch', {
    id: reservation.id,
    data: { ...reservation, id: 6, paiementEffectue: true }
  });

  assert.equal(paid.status, 200);
  assert.equal(paid.payload.record.id, 'reservation-db-id');
  assert.equal(paid.payload.record.paiementEffectue, true);
  assert.equal(paid.payload.record.nom, 'Test');
  assert.equal((await api.request('get')).payload.records[0].paiementEffectue, true);
});

const copyRequest = {
  path: '/api/museum/workspace/planning/copies',
  body: {
    requestId: 'a5570a1e-1fe8-4de3-a7bc-21f8ddf327cc',
    records: ['2026-12-15', '2026-12-16'].map(date => ({
      personnel: 'Test', date, recurring: false, until: '', horaire: '09:00-12:00', tache: 'Accueil', labelId: 'label-id'
    }))
  }
};

test('copying to multiple dates appends records and retries do not duplicate them', async () => {
  const api = harness();
  api.records.set('original', { id: 'original', section: 'planning', data: { personnel: 'Test', jour: 'Mardi', horaire: '09:00-10:00' } });
  const first = await api.request('post', copyRequest);
  const retry = await api.request('post', copyRequest);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.deepEqual(first.payload, retry.payload);
  assert.equal(first.payload.records.length, 2);
  assert.equal(first.payload.records[1].date, '2026-12-16');
  assert.equal(first.payload.records[0].labelId, 'label-id');
  assert.equal(api.records.size, 4);
  assert.equal(api.records.get('original').data.horaire, '09:00-10:00');
});

test('failed multi-date copy rolls back all additions and can be retried', async () => {
  const api = harness({ failCreateAt: 2 });
  assert.equal((await api.request('post', copyRequest)).status, 500);
  assert.equal(api.records.size, 1);
  assert.equal((await api.request('post', copyRequest)).status, 200);
  assert.equal(api.records.size, 3);
  const invalid = await api.request('post', { ...copyRequest, body: { ...copyRequest.body, records: [] } });
  assert.equal(invalid.status, 400);
});

test('created demo records return an editable and deletable database ID', async () => {
  const api = harness();
  const created = await api.request('post', { data: { id: 6, paiementEffectue: false } });
  assert.equal(created.status, 201);
  assert.equal(created.payload.record.id, 'created-db-id');
  assert.equal((await api.request('delete', { id: created.payload.record.id })).status, 200);
  assert.equal(api.records.has('created-db-id'), false);
  assert.equal(api.records.has('reservation-db-id'), true);
});

test('a missing record or wrong section stays a 404 rather than matching an embedded ID', async () => {
  const api = harness();
  for (const params of [{ id: '6' }, { id: 'reservation-db-id', section: 'tickets' }]) {
    assert.equal((await api.request('patch', { ...params, data: { paiementEffectue: true } })).status, 404);
  }
  assert.equal(api.records.get('reservation-db-id').data.paiementEffectue, false);
});

test('planning labels retain their color and identity after saving and reloading', async () => {
  const api = harness();
  const section = 'planning-labels';
  const created = await api.request('post', { section, data: { nom: 'Atelier', color: '#facc15' } });
  assert.equal(created.status, 201);
  const id = created.payload.record.id;
  const updated = await api.request('patch', { section, id, data: { nom: 'Maintenance', color: '#16a34a' } });
  assert.equal(updated.status, 200);
  const listed = await api.request('get', { section });
  assert.equal(listed.payload.records.length, 1);
  assert.equal(listed.payload.records[0].id, id);
  assert.equal(listed.payload.records[0].nom, 'Maintenance');
  assert.equal(listed.payload.records[0].color, '#16a34a');
  assert.equal((await api.request('get', { section: 'unknown-section' })).status, 404);
});
