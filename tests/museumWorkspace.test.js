import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { museumTeamDirectory } from '../src/lib/museumTeam.js';
import { museumPlanningReplacements, validMuseumPlanningCopy } from '../src/lib/museumPlanning.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf('const museumWorkspaceSections =');
const end = server.indexOf('// Routes RétroMail', start);
assert.ok(start >= 0 && end > start);

function harness({ failCreateAt, members = [], users = [], teamFailure = false } = {}) {
  let createCount = 0;
  const records = new Map([
    ['reservation-db-id', { id: 'reservation-db-id', section: 'reservations', data: { id: 6, nom: 'Test', paiementEffectue: false } }]
  ]);
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [
    method, (path, ...callbacks) => handlers.set(`${method} ${path}`, callbacks)
  ]));
  const prisma = {
    members: { findMany: async () => {
      if (teamFailure) throw new Error('Simulated directory failure');
      return members;
    } },
    site_users: { findMany: async () => users },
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
  vm.runInNewContext(server.slice(start, end), { app, prisma, museumTeamDirectory, museumPlanningReplacements, validMuseumPlanningCopy, requireAuth(_req, _res, next) { next(); }, console });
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

test('museum team uses directory identities, includes volunteers and hides unlinked legacy staff without deleting them', async () => {
  const members = [{ id: 'm1', firstName: 'Camille', lastName: 'Test', email: 'member@example.invalid', phone: '0100000000', role: 'MEMBER' }];
  const users = [
    { id: 'u1', firstName: 'Old', lastName: 'Identity', email: 'old@example.invalid', linkedMemberId: 'm1', role: 'VOLUNTEER' },
    { id: 'u2', firstName: 'Duplicate', lastName: 'Email', email: 'MEMBER@example.invalid', role: 'VOLUNTEER' },
    { id: 'u3', firstName: 'Alex', lastName: 'Volunteer', email: 'volunteer@example.invalid', role: 'Bénévole' },
    { id: 'u4', firstName: 'External', lastName: 'Account', email: 'other@example.invalid', role: 'MEMBER' }
  ];
  const api = harness({ members, users });
  api.records.set('linked', { id: 'linked', section: 'staff', data: { memberId: 'm1', nom: 'Stale name', tel: 'obsolete', role: 'Guide', competences: ['Accueil'], disponibilite: 'Samedi' } });
  api.records.set('demo', { id: 'demo', section: 'staff', data: { nom: 'Fictional', competences: [] } });
  const response = await api.request('get', { path: '/api/museum/team' });
  assert.equal(response.status, 200);
  assert.equal(response.payload.records.length, 2);
  assert.equal(response.payload.unlinkedCount, 1);
  const member = response.payload.records.find(person => person.memberId === 'm1');
  assert.equal(member.nom, 'Camille Test');
  assert.equal(member.tel, '0100000000');
  assert.equal(member.role, 'Guide');
  assert.equal(member.settingsId, 'linked');
  assert.equal(response.payload.records.find(person => person.userId === 'u3').source, 'Bénévole');
  assert.equal(api.records.has('demo'), true);
  members[0].firstName = 'Renamed';
  members[0].phone = '0200000000';
  const refreshed = await api.request('get', { path: '/api/museum/team' });
  const updated = refreshed.payload.records.find(person => person.id === member.id);
  assert.equal(updated.nom, 'Renamed Test');
  assert.equal(updated.tel, '0200000000');
  assert.deepEqual(updated.competences, ['Accueil']);
});

test('empty team does not create demo staff and directory failure is not an empty success', async () => {
  const api = harness();
  const empty = await api.request('get', { path: '/api/museum/team' });
  assert.equal(empty.status, 200);
  assert.equal(empty.payload.records.length, 0);
  assert.equal(api.records.size, 1);
  const failed = await harness({ teamFailure: true }).request('get', { path: '/api/museum/team' });
  assert.equal(failed.status, 500);
  assert.match(failed.payload.error, /synchroniser/);
});

test('replacement removes dated blocks and excludes only targeted occurrences of recurring series', async () => {
  const api = harness();
  api.records.set('dated', { id: 'dated', section: 'planning', data: { personnel: 'Test', date: '2026-12-15', horaire: '08:00-09:00' } });
  api.records.set('weekly', { id: 'weekly', section: 'planning', data: { personnel: 'Test', date: '2026-12-01', recurring: true, until: '2026-12-31', horaire: '09:00-17:00' } });
  api.records.set('legacy', { id: 'legacy', section: 'planning', data: { personnel: 'Test', jour: 'Mercredi', horaire: '10:00-12:00', excludedDates: ['2026-12-02'] } });
  api.records.set('other', { id: 'other', section: 'planning', data: { personnel: 'Other', date: '2026-12-15' } });
  const request = { ...copyRequest, body: { ...copyRequest.body, mode: 'replace' } };
  const response = await api.request('post', request);
  assert.equal(response.status, 200);
  assert.equal(api.records.has('dated'), false);
  assert.deepEqual(api.records.get('weekly').data.excludedDates, ['2026-12-15']);
  assert.deepEqual(api.records.get('legacy').data.excludedDates, ['2026-12-02', '2026-12-16']);
  assert.equal(api.records.get('weekly').data.until, '2026-12-31');
  assert.equal(api.records.has('other'), true);
  assert.equal(response.payload.planning.length, 5);
  const retry = await api.request('post', request);
  assert.deepEqual(retry.payload, response.payload);
});

test('replacement failure restores removed blocks and recurring exclusions together', async () => {
  const api = harness({ failCreateAt: 2 });
  const dated = { id: 'dated', section: 'planning', data: { personnel: 'Test', date: '2026-12-15' } };
  const weekly = { id: 'weekly', section: 'planning', data: { personnel: 'Test', jour: 'Mercredi' } };
  api.records.set(dated.id, dated);
  api.records.set(weekly.id, weekly);
  const request = { ...copyRequest, body: { ...copyRequest.body, mode: 'replace' } };
  assert.equal((await api.request('post', request)).status, 500);
  assert.deepEqual(api.records.get('dated'), dated);
  assert.deepEqual(api.records.get('weekly'), weekly);
  assert.equal(api.records.size, 3);
  const invalid = { ...request, body: { ...request.body, records: [{ personnel: 'Test', date: '2026-02-30', recurring: false }] } };
  assert.equal((await api.request('post', invalid)).status, 400);
  assert.equal(api.records.has('dated'), true);
});
