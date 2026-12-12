import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf('const museumWorkspaceSections =');
const end = server.indexOf('// Routes RétroMail', start);
assert.ok(start >= 0 && end > start);

function harness() {
  const records = new Map([
    ['reservation-db-id', { id: 'reservation-db-id', section: 'reservations', data: { id: 6, nom: 'Test', paiementEffectue: false } }]
  ]);
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [
    method, (path, ...callbacks) => handlers.set(`${method} ${path}`, callbacks.at(-1))
  ]));
  const prisma = {
    museumWorkspaceRecord: {
      findMany: async ({ where }) => [...records.values()].filter(record => record.section === where.section),
      findFirst: async ({ where }) => {
        const record = records.get(where.id);
        return record?.section === where.section ? record : null;
      },
      create: async ({ data }) => {
        const record = { ...data, id: 'created-db-id' };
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
  vm.runInNewContext(server.slice(start, end), { app, prisma, requireAuth() {}, console });
  return {
    records,
    request: async (method, { section = 'reservations', id, data } = {}) => {
      let status = 200;
      let payload;
      const res = {
        status(code) { status = code; return this; },
        json(value) { payload = value; return this; }
      };
      const path = `/api/museum/workspace/:section${id === undefined ? '' : '/:id'}`;
      await handlers.get(`${method} ${path}`)({ params: { section, id }, body: { data } }, res);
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
