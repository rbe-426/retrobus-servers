import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import {
  monthlyInstallments, normalizeInstallmentPlan, installmentOperationData,
  InstallmentPlanError, recordInstallmentPayment,
} from '../src/lib/installmentPlan.js';
import { nextPlannedInstallment, renderInstallmentPlan } from '../../src/lib/installmentTemplate.js';
import { DEFAULT_TEMPLATE, renderQuoteHeader, renderTemplate, toPreviewDocument } from '../../src/lib/quoteTemplate.js';
import * as frontendRules from '../../src/lib/installmentPlan.js';
import * as apiRules from '../src/lib/installmentPlan.js';

const example = () => ({
  version: 1, reference: 'ECH-TEST', date: '2026-12-15', debtor: 'Association test',
  debtorDetails: 'Adresse du débiteur', creditor: 'Fournisseur test', creditorDetails: '',
  purpose: 'Règlement facture F-42', payment: 'Virement avec référence ECH-TEST',
  conditions: 'Condition personnalisée\nDeuxième ligne', totalAmount: '100.00',
  installments: monthlyInstallments('100', 3, '2028-01-31'),
});

test('independent frontend rules match API calculations, normalization and validation errors', () => {
  const outcome = (rules, method, args) => {
    try { return { value: rules[method](...args) }; }
    catch (error) {
      assert.ok(error instanceof rules.InstallmentPlanError);
      return { error: error.message, status: error.status };
    }
  };
  const cases = [
    ['monthlyInstallments', ['100', 3, '2028-01-31']],
    ['monthlyInstallments', ['1500', 15, '2027-01-31']],
    ['monthlyInstallments', ['0,02', 2, '2027-01-31']],
    ['monthlyInstallments', ['0.01', 2, '2028-01-01']],
    ['monthlyInstallments', ['100', 1.5, '2028-01-01']],
    ['monthlyInstallments', ['100', 3, '2028-02-30']],
    ['monthlyInstallments', ['100', 2, '9999-12-01']],
    ['installmentCents', ['1.001']],
    ['installmentCents', ['9007199254740991']],
    ['normalizeInstallmentPlan', [example()]],
    ['normalizeInstallmentPlan', [{ ...example(), conditions: '  Accord\npersonnalisé  ', totalAmount: '100,00' }]],
    ['normalizeInstallmentPlan', [{ ...example(), creditor: '' }]],
    ['normalizeInstallmentPlan', [{ ...example(), totalAmount: '99.99' }]],
    ['normalizeInstallmentPlan', [{ ...example(), installments: [] }]],
    ['normalizeInstallmentPlan', [{ ...example(), installments: [...example().installments].reverse() }]],
    ['normalizeInstallmentPlan', [{ ...example(), conditions: 'x'.repeat(20001) }]],
  ];
  for (const [method, args] of cases) {
    assert.deepEqual(outcome(frontendRules, method, args), outcome(apiRules, method, args), method);
  }
});

test('monthly split preserves every cent and month-end dates, including leap years', () => {
  assert.deepEqual(monthlyInstallments('100', 3, '2028-01-31'), [
    { date: '2028-01-31', amount: '33.34' },
    { date: '2028-02-29', amount: '33.33' },
    { date: '2028-03-31', amount: '33.33' },
  ]);
  assert.equal(monthlyInstallments('0,02', 2, '2027-01-31')[1].date, '2027-02-28');
  for (const args of [['0.01', 2, '2028-01-01'], ['100', 1.5, '2028-01-01'], ['1.001', 1, '2028-01-01'], ['100', 3, '2028-02-30']]) {
    assert.throws(() => monthlyInstallments(...args), InstallmentPlanError);
  }
});

test('server rejects missing fields, invalid dates, inconsistent totals and forged row amounts', () => {
  const invalid = [
    { ...example(), creditor: '' },
    { ...example(), payment: '' },
    { ...example(), date: '2026-02-30' },
    { ...example(), totalAmount: '99.99' },
    { ...example(), installments: [] },
    { ...example(), installments: [{ date: '2026-12-31', amount: '0' }] },
    { ...example(), installments: [{ date: '2026-12-31', amount: '50' }, { date: '2026-12-30', amount: '50' }] },
  ];
  invalid.forEach(value => assert.throws(() => normalizeInstallmentPlan(value), InstallmentPlanError));
  const plan = example();
  plan.installments[0].amount = '40';
  plan.installments[1].amount = '30';
  plan.installments[2].amount = '30';
  assert.equal(normalizeInstallmentPlan(plan).installments[0].amount, '40.00');
});

test('document reuses quote header and escapes editable text without injecting payment instructions', () => {
  const plan = { ...example(), creditor: '<script>alert(1)</script>', conditions: '<img src=x onerror=alert(1)>' };
  const html = renderInstallmentPlan(plan);
  assert.ok(html.includes(renderQuoteHeader()));
  assert.ok(renderTemplate(DEFAULT_TEMPLATE).includes(renderQuoteHeader()));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('ECH-TEST'));
  assert.ok(!html.includes('FR76'));
  assert.ok(!renderInstallmentPlan({ ...plan, conditions: '' }).includes('<h2>Conditions particulières</h2>'));
  const printable = toPreviewDocument(renderInstallmentPlan({ ...plan, conditions: '{{RIB_ASSO}}' }), { type: 'INSTALLMENT' });
  assert.ok(printable.includes('<title>Aperçu Échéancier'));
  assert.ok(printable.includes('&#123;&#123;RIB_ASSO}}'));
  assert.ok(!printable.includes('FR76'));
});

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = server.indexOf("app.get('/api/finance/scheduled-operations',");
const end = server.indexOf('// SIMULATIONS ENDPOINT', start);
assert.ok(start > 0 && end > start);

function harness() {
  const rows = new Map();
  const payments = new Map();
  const fail = { create: false, update: false, list: false };
  const handlers = new Map();
  const state = { scheduled: [], scheduledOperations: [] };
  const prisma = {
    scheduled_operations: {
      findMany: async () => { if (fail.list) throw new Error('Offline'); return structuredClone([...rows.values()]); },
      findUnique: async ({ where }) => structuredClone(rows.get(where.id) || null),
      create: async ({ data }) => { if (fail.create) throw new Error('Offline'); rows.set(data.id, structuredClone(data)); return structuredClone(data); },
      update: async ({ where, data }) => {
        if (fail.update) throw new Error('Offline');
        const row = { ...rows.get(where.id), ...structuredClone(data) };
        rows.set(where.id, row);
        return structuredClone(row);
      },
      delete: async ({ where }) => rows.delete(where.id),
    },
    scheduled_operation_payments: {
      count: async ({ where }) => [...payments.values()].filter(row => row.scheduledOperationId === where.scheduledOperationId).length,
      findMany: async ({ where }) => structuredClone([...payments.values()].filter(row => row.scheduledOperationId === where.scheduledOperationId)),
      create: async ({ data }) => { payments.set(data.id, structuredClone(data)); return structuredClone(data); },
      delete: async ({ where }) => payments.delete(where.id),
    },
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, 'Serializable');
      const before = { rows: structuredClone(rows), payments: structuredClone(payments) };
      try { return await callback(prisma); }
      catch (error) {
        rows.clear(); payments.clear();
        before.rows.forEach((value, key) => rows.set(key, value));
        before.payments.forEach((value, key) => payments.set(key, value));
        throw error;
      }
    },
  };
  const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [
    method, (route, ...callbacks) => handlers.set(`${method} ${route}`, callbacks),
  ]));
  vm.runInNewContext(server.slice(start, end), {
    app, prisma, state, uid: randomUUID, debouncedSave() {},
    installmentOperationData, InstallmentPlanError,
    requireAuth(req, res, next) { if (!req.user) return res.status(401).json({ error: 'Auth required' }); next(); },
    console: { log() {}, warn() {}, error() {} },
  });
  const request = async (method, body = {}, id, authenticated = true) => {
    let status = 200;
    let payload;
    const res = { status(code) { status = code; return this; }, json(value) { payload = JSON.parse(JSON.stringify(value)); return this; } };
    const req = { body, params: { id }, query: {}, user: authenticated ? { email: 'test@example.test' } : null };
    for (const callback of handlers.get(`${method} /api/finance/scheduled-operations${id ? '/:id' : ''}`)) {
      let next = false;
      await callback(req, res, () => { next = true; });
      if (!next) break;
    }
    return { status, payload };
  };
  return { request, rows, payments, state, prisma, fail };
}

test('create, reload and edit a complete document through the existing API; legacy operations remain valid', async () => {
  const api = harness();
  const created = await api.request('post', { paymentPlan: example(), amount: 9999, remainingTotalAmount: 0 });
  assert.equal(created.status, 201);
  const id = created.payload.id;
  assert.equal(created.payload.amount, 33.34);
  assert.equal(created.payload.totalAmount, 100);
  assert.equal(created.payload.remainingTotalAmount, 100);
  assert.equal(created.payload.paymentsCount, 0);
  api.state.scheduled = [];
  api.state.scheduledOperations = [];
  const listed = await api.request('get');
  assert.deepEqual(listed.payload.operations[0].paymentPlan, example());
  const updated = await api.request('put', { paymentPlan: { ...example(), conditions: 'Nouvelles conditions' } }, id);
  assert.equal(updated.status, 200);
  assert.equal((await api.request('get')).payload.operations[0].paymentPlan.conditions, 'Nouvelles conditions');
  api.fail.update = true;
  assert.equal((await api.request('put', { paymentPlan: example() }, id)).status, 500);
  assert.equal((await api.request('get')).payload.operations[0].paymentPlan.conditions, 'Nouvelles conditions');
  api.fail.update = false;
  const legacy = await api.request('post', { type: 'SCHEDULED_PAYMENT', description: 'Abonnement', amount: 25, frequency: 'MONTHLY' });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.payload.paymentPlan, undefined);
  assert.equal((await api.request('put', { description: 'Abonnement modifié' }, legacy.payload.id)).status, 200);
});

test('invalid input, missing IDs and persistence failures never return success or save in memory', async () => {
  const api = harness();
  assert.equal((await api.request('post', { paymentPlan: example() }, undefined, false)).status, 401);
  assert.equal((await api.request('post', { paymentPlan: { ...example(), totalAmount: '5' } })).status, 400);
  api.fail.create = true;
  assert.equal((await api.request('post', { paymentPlan: example() })).status, 500);
  assert.equal(api.rows.size, 0);
  assert.equal(api.state.scheduled.length, 0);
  assert.equal((await api.request('put', { paymentPlan: example() }, 'missing')).status, 404);
  api.fail.list = true;
  assert.equal((await api.request('get')).status, 500);
});

test('paid schedules preserve totals and dates but allow editing conditions without losing payments', async () => {
  const api = harness();
  const created = await api.request('post', { paymentPlan: example() });
  const id = created.payload.id;
  const result = await recordInstallmentPayment(api.prisma, id, { id: 'p1', amount: '10', period: '2028-01-31' });
  assert.equal(result.operation.remainingTotalAmount, 90);
  assert.deepEqual(nextPlannedInstallment(result.operation), { date: '2028-01-31', amount: 23.34 });
  assert.equal((await api.request('put', { paymentPlan: { ...example(), conditions: 'Accord mis à jour' } }, id)).status, 200);
  assert.equal(api.rows.get(id).remainingTotalAmount, 90);
  const changed = { ...example(), totalAmount: '200', installments: monthlyInstallments('200', 3, '2028-01-31') };
  assert.equal((await api.request('put', { paymentPlan: changed }, id)).status, 409);
  assert.equal((await api.request('put', { totalAmount: 200 }, id)).status, 400);
  assert.equal(api.payments.size, 1);
});

test('payments reconcile exact balances, reject overpayment and roll back failed balance updates', async () => {
  const api = harness();
  const { payload: created } = await api.request('post', { paymentPlan: example() });
  const id = created.id;
  api.fail.update = true;
  await assert.rejects(recordInstallmentPayment(api.prisma, id, { id: 'p1', amount: '10', period: '2028-01-31' }), /Offline/);
  assert.equal(api.payments.size, 0);
  api.fail.update = false;
  const paid = await recordInstallmentPayment(api.prisma, id, { id: 'p1', amount: '100', period: '2028-01-31' });
  assert.equal(paid.operation.remainingTotalAmount, 0);
  assert.equal(nextPlannedInstallment(paid.operation), null);
  await assert.rejects(recordInstallmentPayment(api.prisma, id, { id: 'p2', amount: '0.01', period: '2028-02-29' }), /dépasse/);
  await assert.rejects(recordInstallmentPayment(api.prisma, id, { deleteId: 'other-payment' }), /introuvable/);
  const undone = await recordInstallmentPayment(api.prisma, id, { deleteId: 'p1' });
  assert.equal(undone.operation.remainingTotalAmount, 100);
  assert.equal(undone.operation.paymentsCount, 0);
});
