import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import { createMuseumTicketingRouter } from '../src/routes/museumTicketing.routes.js';
import { museumCodeInput, quoteMuseumReservation, museumReservationInput } from '../src/lib/museumTicketing.js';

const catalog = {
  tickets: [{ id: 'adult', nom: 'Adulte', prix: 9, actif: true }],
  reductions: [{ id: 'student', nom: 'Etudiant', pourcentage: 20, justificatif: 'Carte', actif: true }],
  exonerations: [{ id: 'free', nom: 'Gratuit', actif: true }],
  codes: [{ id: 'promo', code: 'PROMO', nom: 'Promotion', type: 'percentage', value: 10, usedCount: 0, maxUses: 1, actif: true }]
};
const input = () => ({
  requestId: randomUUID(), nom: 'Visite test', email: 'test@example.test',
  dateReservation: '2026-12-12', creneauSouhaite: '14:00', channel: 'reservation', promoCode: 'PROMO',
  visitors: [{ name: 'Adulte', ticketId: 'adult' }, { name: 'Etudiant', ticketId: 'adult', reductionId: 'student' }]
});

test('pricing uses server catalogs, rounds cents and preserves per-visitor justification', () => {
  const quote = quoteMuseumReservation({ ...input(), montantTotal: 0 }, catalog);
  assert.equal(quote.subtotalCents, 1620);
  assert.equal(quote.promo.discountCents, 162);
  assert.equal(quote.totalCents, 1458);
  assert.equal(quote.visitors[1].justification, 'Carte');
  assert.equal(museumReservationInput(input(), quote).montantTotal, 14.58);
  const free = quoteMuseumReservation({ visitors: [{ ticketId: 'adult', exonerationId: 'free' }] }, catalog);
  assert.equal(free.totalCents, 0);
  assert.throws(() => quoteMuseumReservation({ visitors: [{ ticketId: 'adult', exonerationId: 'free', reductionId: 'student' }] }, catalog));
  assert.throws(() => quoteMuseumReservation({ visitors: [{ ticketId: 'deleted' }] }, catalog));
  assert.throws(() => museumReservationInput({ ...input(), dateReservation: '2026-99-99' }, quote), /date/);
});

test('promo limits, validity and internal operator restrictions are enforced', () => {
  const internal = museumCodeInput({ code: 'STAFF', nom: 'Interne', type: 'fixed', value: 50, internal: true, allowedEmails: 'allowed@example.test', validUntil: '2026-12-31', maxUses: 2 });
  const items = { ...catalog, codes: [{ ...internal, id: 'internal', usedCount: 0 }] };
  assert.throws(() => quoteMuseumReservation({ ...input(), promoCode: 'STAFF' }, items, 'other@example.test', '2026-12-12'), /autorisé/);
  assert.equal(quoteMuseumReservation({ ...input(), promoCode: 'STAFF' }, items, 'allowed@example.test', '2026-12-12').totalCents, 0);
  assert.throws(() => quoteMuseumReservation({ ...input(), promoCode: 'STAFF' }, items, 'allowed@example.test', '2027-01-01'), /période/);
  assert.throws(() => quoteMuseumReservation(input(), { ...catalog, codes: [{ ...catalog.codes[0], usedCount: 1 }] }), /épuisé/);
});

async function harness(t) {
  let rows = new Map();
  for (const [key, section] of [['tickets', 'tickets'], ['reductions', 'reductions'], ['exonerations', 'exonerations'], ['codes', 'museum-codes']]) {
    for (const item of catalog[key]) rows.set(item.id, { id: item.id, section, data: structuredClone(item) });
  }
  let failArrival = false;
  const matches = (row, where) => (!where.id || row.id === where.id) && (!where.section || (typeof where.section === 'string' ? row.section === where.section : where.section.in.includes(row.section)));
  const prisma = {
    museumWorkspaceRecord: {
      findMany: async ({ where }) => structuredClone([...rows.values()].filter(row => matches(row, where))),
      findUnique: async ({ where }) => structuredClone(rows.get(where.id) || null),
      findFirst: async ({ where }) => structuredClone([...rows.values()].find(row => matches(row, where)) || null),
      create: async ({ data }) => {
        if (failArrival && data.section === 'visitors') throw new Error('Simulated storage failure');
        const row = { ...structuredClone(data), id: data.id || randomUUID() };
        rows.set(row.id, row);
        return structuredClone(row);
      },
      update: async ({ where, data }) => {
        const row = { ...rows.get(where.id), ...structuredClone(data) };
        rows.set(row.id, row);
        return structuredClone(row);
      }
    },
    $transaction: async (callback) => {
      const before = structuredClone(rows);
      try { return await callback(prisma); }
      catch (error) { rows = before; throw error; }
    }
  };
  const app = express();
  app.use(express.json());
  app.use(createMuseumTicketingRouter({
    prisma,
    requireAuth(req, res, next) {
      if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthenticated' });
      req.user = { email: 'test@example.test' };
      next();
    }
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    rows: () => rows,
    failArrival: () => { failArrival = true; },
    request: async (path, body, method = 'POST') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: { 'Content-Type': 'application/json', Authorization: 'test' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, body: await response.json() };
    }
  };
}

test('reservation, payment and admission persist once even when requests are retried', async t => {
  const api = await harness(t);
  const body = input();
  const created = await api.request('/reservations', body);
  assert.equal(created.status, 201);
  assert.equal(created.body.record.montantTotal, 14.58);
  assert.equal(created.body.record.paiementEffectue, false);
  assert.equal((await api.request('/reservations', body)).body.record.id, body.requestId);
  assert.equal(api.rows().get('promo').data.usedCount, 1);
  assert.equal((await api.request(`/reservations/${body.requestId}/arrival`, {})).status, 409);
  assert.equal((await api.request(`/reservations/${body.requestId}/payment`, { method: 'CB', confirmed: true })).status, 400);
  const checks = { identityVerified: true, documentsVerified: true };
  const payment = await api.request(`/reservations/${body.requestId}/payment`, { ...checks, confirmed: true, method: 'CB' });
  assert.equal(payment.body.record.payment.amount, 14.58);
  const repeated = await api.request(`/reservations/${body.requestId}/payment`, { ...checks, confirmed: true, method: 'Espèces' });
  assert.equal(repeated.body.record.payment.method, 'CB');
  const arrival = await api.request(`/reservations/${body.requestId}/arrival`, checks);
  assert.equal(arrival.status, 200);
  assert.ok(arrival.body.record.arrivedAt);
  assert.equal(arrival.body.visitor.reservationId, body.requestId);
  await api.request(`/reservations/${body.requestId}/arrival`, checks);
  assert.equal([...api.rows().values()].filter(row => row.section === 'visitors').length, 1);
  assert.equal((await api.request(`/reservations/${body.requestId}`, body, 'PATCH')).status, 409);
});

test('editing an unpaid reservation retains one promo use; invalid edits roll back', async t => {
  const api = await harness(t);
  const body = input();
  await api.request('/reservations', body);
  const quote = await api.request('/quote', { ...body, reservationId: body.requestId });
  assert.equal(quote.status, 200);
  const edited = await api.request(`/reservations/${body.requestId}`, { ...body, nom: 'Updated' }, 'PATCH');
  assert.equal(edited.body.record.nom, 'Updated');
  assert.equal(api.rows().get('promo').data.usedCount, 1);
  const invalid = await api.request(`/reservations/${body.requestId}`, { ...body, visitors: [] }, 'PATCH');
  assert.equal(invalid.status, 400);
  assert.equal(api.rows().get(body.requestId).data.nom, 'Updated');
  assert.equal(api.rows().get('promo').data.usedCount, 1);
});

test('a failed admission leaves the paid reservation available for retry', async t => {
  const api = await harness(t);
  const body = { ...input(), channel: 'walkin', email: '' };
  await api.request('/reservations', body);
  const checks = { identityVerified: true, documentsVerified: true, confirmed: true, method: 'CB' };
  await api.request(`/reservations/${body.requestId}/payment`, checks);
  api.failArrival();
  assert.equal((await api.request(`/reservations/${body.requestId}/arrival`, checks)).status, 500);
  assert.equal(api.rows().get(body.requestId).data.paiementEffectue, true);
  assert.equal(api.rows().get(body.requestId).data.arrivedAt, undefined);
  assert.equal([...api.rows().values()].filter(row => row.section === 'visitors').length, 0);
});
