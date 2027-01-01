import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { deriveClientTokenKey } from '../src/lib/clientPortal.js';
import { createClientPortalRouters } from '../src/routes/clientPortal.routes.js';

const matches = (row, where = {}) => Object.entries(where).every(([field, rule]) => {
  if (field === 'OR') return rule.some((alternative) => matches(row, alternative));
  if (rule && typeof rule === 'object' && !(rule instanceof Date)) {
    if ('equals' in rule) return String(row[field] ?? '').toLowerCase() === String(rule.equals).toLowerCase();
    if ('not' in rule) return row[field] !== rule.not;
    if ('in' in rule) return rule.in.includes(row[field]);
  }
  return row[field] === rule;
});

const table = (rows) => ({
  rows,
  findUnique: async ({ where }) => rows.find((row) => matches(row, where)) || null,
  findFirst: async ({ where }) => rows.find((row) => matches(row, where)) || null,
  findMany: async ({ where }) => rows.filter((row) => matches(row, where)),
  create: async ({ data }) => { const row = { tokenVersion: 0, lastLoginAt: null, avatar: null, avatarMime: null, createdAt: new Date(), ...data }; rows.push(row); return row; },
  update: async ({ where, data }) => {
    const row = rows.find((candidate) => matches(candidate, where));
    for (const [field, value] of Object.entries(data)) row[field] = value?.increment ? row[field] + value.increment : value;
    return row;
  },
});

const setup = async () => {
  const sent = [];
  const prisma = {
    clientPortalAccount: table([]),
    financeClient: table([
      { id: 'c1', name: 'Client Un', company: null, type: 'PARTICULIER', email: 'un@exemple.fr', phone: null, address: null, siret: '111' },
      { id: 'c2', name: 'Client Deux', company: null, type: 'PARTICULIER', email: 'deux@exemple.fr', phone: null, address: null, siret: '222' },
    ]),
    financial_documents: table([
      { id: 'd1', clientId: 'c1', type: 'QUOTE', number: 'D-1', title: 'Devis envoyé', amount: 100, amountPaid: 0, quoteStatus: 'SENT', htmlContent: '<p>un</p>', internalNotes: 'secret' },
      { id: 'd2', clientId: 'c1', type: 'QUOTE', number: 'D-2', title: 'Brouillon', amount: 100, amountPaid: 0, quoteStatus: 'DRAFT', htmlContent: '<p>brouillon</p>' },
      { id: 'd3', clientId: 'c2', type: 'INVOICE', number: 'F-3', title: 'Facture autre client', amount: 900, amountPaid: 0, invoiceStatus: 'SENT', htmlContent: '<p>deux</p>' },
    ]),
    clientDocumentSignature: (() => { const signatures = table([]); const create = signatures.create; signatures.create = async (args) => { if (signatures.rows.some((row) => row.documentId === args.data.documentId)) throw Object.assign(new Error('unique'), { code: 'P2002' }); return create(args); }; return signatures; })(),
    scheduled_operations: table([
      { id: 'op1', clientId: 'c1', totalAmount: 100, paymentPlan: { reference: 'ECH-1', totalAmount: '100.00', installments: [{ date: '2027-02-01', amount: '100.00' }] }, scheduled_operation_payments: [] },
      { id: 'op2', clientId: 'c2', totalAmount: 500, paymentPlan: { reference: 'ECH-2', totalAmount: '500.00', installments: [{ date: '2027-02-01', amount: '500.00' }] }, scheduled_operation_payments: [] },
      { id: 'op3', clientId: null, totalAmount: 50, paymentPlan: { reference: 'ECH-3', totalAmount: '50.00', installments: [{ date: '2027-02-01', amount: '50.00' }] }, scheduled_operation_payments: [] },
    ]),
    $transaction: async (operations) => Promise.all(operations),
  };
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => { if (req.get('authorization') === 'Bearer staff') req.user = { email: 'staff@rbe.fr' }; next(); });
  const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Unauthorized' }));
  const routers = createClientPortalRouters({
    prisma, requireAuth, tokenKey: deriveClientTokenKey('secret-de-test'),
    sendAccessEmail: async (message) => { sent.push(message); return true; },
  });
  app.use('/api/client-portal', routers.portal);
  app.use('/api/finance/clients', routers.admin);
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, staff, body } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Client-Token': token } : {}), ...(staff ? { Authorization: 'Bearer staff' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const openAccount = async (clientId) => {
    await call('POST', `/api/finance/clients/${clientId}/portal-access`, { staff: true });
    const { identifier, temporaryPassword } = sent.at(-1);
    const login = await call('POST', '/api/client-portal/login', { body: { identifier, password: temporaryPassword } });
    const changed = await call('POST', '/api/client-portal/password', { token: login.data.token, body: { currentPassword: temporaryPassword, newPassword: `MotDePasse-${clientId}-42` } });
    return { identifier, temporaryPassword, firstToken: login.data.token, token: changed.data.token };
  };
  return { prisma, sent, call, openAccount, close: () => new Promise((resolve) => server.close(resolve)) };
};

test('only staff can create an access, and the temporary password is never returned once e-mailed', async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.call('POST', '/api/finance/clients/c1/portal-access')).status, 401);
    const created = await ctx.call('POST', '/api/finance/clients/c1/portal-access', { staff: true });
    assert.equal(created.status, 201);
    assert.equal(created.data.emailSent, true);
    assert.equal('temporaryPassword' in created.data, false);
    assert.equal(JSON.stringify(created.data).includes('passwordHash'), false);
    assert.equal(ctx.sent[0].email, 'un@exemple.fr');
    assert.notEqual(ctx.prisma.clientPortalAccount.rows[0].passwordHash, ctx.sent[0].temporaryPassword);
  } finally { await ctx.close(); }
});

test('the temporary password only allows choosing a new one, then is dead', async () => {
  const ctx = await setup();
  try {
    await ctx.call('POST', '/api/finance/clients/c1/portal-access', { staff: true });
    const { identifier, temporaryPassword } = ctx.sent[0];
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier, password: 'mauvais' } })).status, 401);
    const login = await ctx.call('POST', '/api/client-portal/login', { body: { identifier: identifier.toLowerCase(), password: temporaryPassword } });
    assert.equal(login.status, 200);
    assert.equal(login.data.account.mustChangePassword, true);
    for (const path of ['/documents', '/documents/d1', '/installments']) {
      const blocked = await ctx.call('GET', `/api/client-portal${path}`, { token: login.data.token });
      assert.deepEqual([blocked.status, blocked.data.code], [403, 'PASSWORD_CHANGE_REQUIRED'], path);
    }
    assert.equal((await ctx.call('PUT', '/api/client-portal/me', { token: login.data.token, body: { phone: '0102030405' } })).status, 403);
    const weak = await ctx.call('POST', '/api/client-portal/password', { token: login.data.token, body: { currentPassword: temporaryPassword, newPassword: temporaryPassword } });
    assert.equal(weak.status, 400);
    const changed = await ctx.call('POST', '/api/client-portal/password', { token: login.data.token, body: { currentPassword: temporaryPassword, newPassword: 'UnNouveauSecret42' } });
    assert.equal(changed.status, 200);
    assert.equal((await ctx.call('GET', '/api/client-portal/documents', { token: login.data.token })).status, 401, 'old session revoked');
    assert.equal((await ctx.call('GET', '/api/client-portal/documents', { token: changed.data.token })).status, 200);
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier, password: temporaryPassword } })).status, 401);
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier: 'UN@exemple.fr', password: 'UnNouveauSecret42' } })).status, 200);
  } finally { await ctx.close(); }
});

test('an expired temporary password is refused', async () => {
  const ctx = await setup();
  try {
    await ctx.call('POST', '/api/finance/clients/c1/portal-access', { staff: true });
    ctx.prisma.clientPortalAccount.rows[0].temporaryPasswordExpiresAt = new Date(Date.now() - 1000);
    const { identifier, temporaryPassword } = ctx.sent[0];
    const login = await ctx.call('POST', '/api/client-portal/login', { body: { identifier, password: temporaryPassword } });
    assert.deepEqual([login.status, login.data.code, 'token' in login.data], [403, 'TEMPORARY_PASSWORD_EXPIRED', false]);
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier, password: 'mauvais' } })).status, 401);
  } finally { await ctx.close(); }
});

test('a client only ever sees their own sent documents and plans', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    const two = await ctx.openAccount('c2');
    const list = await ctx.call('GET', '/api/client-portal/documents', { token: one.token });
    assert.deepEqual(list.data.documents.map((document) => document.id), ['d1']);
    assert.equal(JSON.stringify(list.data).includes('secret'), false);
    assert.equal((await ctx.call('GET', '/api/client-portal/documents/d1', { token: one.token })).data.html, '<p>un</p>');
    assert.equal((await ctx.call('GET', '/api/client-portal/documents/d2', { token: one.token })).status, 404, 'draft');
    assert.equal((await ctx.call('GET', '/api/client-portal/documents/d3', { token: one.token })).status, 404, 'other client');
    assert.equal((await ctx.call('GET', '/api/client-portal/documents/d3', { token: two.token })).status, 200);
    assert.deepEqual((await ctx.call('GET', '/api/client-portal/installments', { token: one.token })).data.plans.map((plan) => plan.id), ['op1']);
    assert.equal((await ctx.call('GET', '/api/client-portal/documents')).status, 401);
    assert.equal((await ctx.call('GET', '/api/client-portal/documents', { token: 'faux.jeton' })).status, 401);
  } finally { await ctx.close(); }
});

test('contact updates touch only the caller and only contact fields', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    await ctx.openAccount('c2');
    const saved = await ctx.call('PUT', '/api/client-portal/me', { token: one.token, body: { phone: '01 02 03 04 05', address: '1 rue A', name: 'Pirate', siret: '999' } });
    assert.equal(saved.status, 200);
    const [first, second] = ctx.prisma.financeClient.rows;
    assert.deepEqual([first.phone, first.address, first.name, first.siret], ['01 02 03 04 05', '1 rue A', 'Client Un', '111']);
    assert.equal(second.phone, null);
    assert.equal((await ctx.call('PUT', '/api/client-portal/me', { token: one.token, body: { email: 'DEUX@exemple.fr' } })).status, 409);
  } finally { await ctx.close(); }
});

test('resetting or disabling an access closes the open sessions', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    assert.equal((await ctx.call('POST', '/api/finance/clients/c1/portal-access', { staff: true })).status, 200);
    assert.equal(ctx.sent.at(-1).identifier, one.identifier, 'identifier kept');
    assert.equal((await ctx.call('GET', '/api/client-portal/me', { token: one.token })).status, 401);
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier: one.identifier, password: 'MotDePasse-c1-42' } })).status, 401);
    const again = await ctx.call('POST', '/api/client-portal/login', { body: { identifier: one.identifier, password: ctx.sent.at(-1).temporaryPassword } });
    assert.equal(again.status, 200);
    assert.equal((await ctx.call('DELETE', '/api/finance/clients/c1/portal-access')).status, 401);
    assert.equal((await ctx.call('DELETE', '/api/finance/clients/c1/portal-access', { staff: true })).data.access.isActive, false);
    assert.equal((await ctx.call('GET', '/api/client-portal/me', { token: again.data.token })).status, 401);
    assert.equal((await ctx.call('POST', '/api/client-portal/login', { body: { identifier: one.identifier, password: ctx.sent.at(-1).temporaryPassword } })).status, 401);
  } finally { await ctx.close(); }
});

test('when the e-mail cannot be sent, staff receive the one-time password to pass on', async () => {
  const ctx = await setup();
  try {
    ctx.prisma.financeClient.rows[0].email = null;
    assert.equal((await ctx.call('POST', '/api/finance/clients/c1/portal-access', { staff: true })).status, 400);
    const app = express();
    app.use(express.json());
    const routers = createClientPortalRouters({
      prisma: ctx.prisma, requireAuth: (_req, _res, next) => next(), tokenKey: deriveClientTokenKey('x'), sendAccessEmail: async () => false,
    });
    app.use('/api/finance/clients', routers.admin);
    const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/finance/clients/c2/portal-access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json();
      assert.equal(data.emailSent, false);
      assert.match(data.temporaryPassword, /.{10,}/);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  } finally { await ctx.close(); }
});

test('a client signs their own pending quote once, and the signed version is kept as proof', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    const two = await ctx.openAccount('c2');
    const body = { signerName: 'Jeanne Martin', signerRole: 'Gérante', consent: true, password: 'MotDePasse-c1-42' };
    const sign = (id, token, overrides = {}) => ctx.call('POST', `/api/client-portal/documents/${id}/sign`, { token, body: { ...body, ...overrides } });
    assert.equal((await ctx.call('GET', '/api/client-portal/documents', { token: one.token })).data.documents[0].canSign, true);
    assert.equal((await sign('d1', one.token, { password: 'mauvais' })).status, 401);
    assert.equal((await sign('d1', one.token, { consent: false })).status, 400);
    assert.equal((await sign('d1', one.token, { signerName: '  ' })).status, 400);
    assert.equal((await sign('d2', one.token)).status, 404, 'draft');
    assert.equal((await sign('d3', one.token)).status, 404, 'other client');
    assert.equal((await sign('d1', two.token, { password: 'MotDePasse-c2-42' })).status, 404, 'not the owner');
    assert.equal((await sign('d1', null)).status, 401);
    assert.equal(ctx.prisma.clientDocumentSignature.rows.length, 0);

    const signed = await sign('d1', one.token);
    assert.equal(signed.status, 201);
    assert.deepEqual([signed.data.document.status, signed.data.document.canSign, signed.data.document.signature.signerName], ['ACCEPTED', false, 'Jeanne Martin']);
    assert.equal(ctx.prisma.financial_documents.rows[0].quoteStatus, 'ACCEPTED');
    const proof = ctx.prisma.clientDocumentSignature.rows[0];
    assert.deepEqual([proof.documentHtml, proof.mention, proof.clientId, proof.documentSha256.length], ['<p>un</p>', 'Bon pour accord', 'c1', 64]);
    assert.equal((await sign('d1', one.token)).status, 409);

    ctx.prisma.financial_documents.rows[0].htmlContent = '<p>modifié après coup</p>';
    const view = await ctx.call('GET', '/api/client-portal/documents/d1', { token: one.token });
    assert.equal(view.data.html.startsWith('<p>un</p>'), true, 'signed version is served');
    assert.match(view.data.html, /Jeanne Martin/);
    assert.equal(view.data.modifiedSinceSignature, true);
    assert.equal((await ctx.call('GET', '/api/finance/clients/c1/portal-signatures')).status, 401);
    const admin = await ctx.call('GET', '/api/finance/clients/c1/portal-signatures', { staff: true });
    assert.deepEqual(admin.data.signatures.map((signature) => signature.documentId), ['d1']);
    assert.equal(JSON.stringify(admin.data).includes('documentHtml'), false);
  } finally { await ctx.close(); }
});

test('a signature cannot inject markup into the document', async () => {
  const { renderSignatureBlock } = await import('../src/lib/clientPortal.js');
  const html = renderSignatureBlock({ signerName: '<img src=x onerror=alert(1)>', signerRole: '"><script>', mention: 'Bon pour accord', signedAt: new Date(), documentSha256: 'a'.repeat(64) });
  assert.equal(/<img|<script/.test(html), false);
});
test('the signature goes inside the client box of the document when there is one', async () => {
  const { applySignature } = await import('../src/lib/clientPortal.js');
  const signature = { signerName: 'Jeanne <b>Martin</b>', signerRole: null, mention: 'Bon pour accord', signedAt: new Date('2027-01-01T21:49:00Z'), documentSha256: 'a'.repeat(64) };
  const box = '<td class="box"><div>Pour le Client (X)</div><div class="muted">Mention manuscrite « Bon pour accord » + Date + Signature</div></td><p>pied</p>';
  const inBox = applySignature(box, signature);
  assert.equal(inBox.includes('Mention manuscrite'), false);
  assert.equal(inBox.endsWith('</td><p>pied</p>'), true, 'nothing added below the document');
  assert.match(inBox, /Pour le Client \(X\)<\/div><div[^>]*>\s*<div[^>]*>« Bon pour accord »/);
  assert.match(inBox, /1 janvier 2027 à 22:49/);
  assert.equal(inBox.includes('<b>Martin</b>'), false);
  assert.match(applySignature('<p>ancien modèle</p>', signature), /^<p>ancien modèle<\/p><div/);
  assert.equal(applySignature(box, null), box);
});
test('staff share a plan with one client at a time, and it then shows in that client space', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    const plans = (token) => ctx.call('GET', '/api/client-portal/installments', { token }).then((r) => r.data.plans.map((plan) => plan.id));
    assert.equal((await ctx.call('PUT', '/api/finance/clients/c1/installment-plans/op3')).status, 401);
    const before = await ctx.call('GET', '/api/finance/clients/c1/installment-plans', { staff: true });
    assert.deepEqual([before.data.shared.map((p) => p.id), before.data.available.map((p) => p.id)], [['op1'], ['op3']]);
    assert.equal((await ctx.call('PUT', '/api/finance/clients/c1/installment-plans/op3', { staff: true })).status, 200);
    assert.deepEqual((await plans(one.token)).sort(), ['op1', 'op3']);
    assert.equal((await ctx.call('PUT', '/api/finance/clients/c1/installment-plans/op2', { staff: true })).status, 409, 'already shared with c2');
    assert.equal((await ctx.call('DELETE', '/api/finance/clients/c1/installment-plans/op2', { staff: true })).status, 404);
    assert.equal((await ctx.call('DELETE', '/api/finance/clients/c1/installment-plans/op3', { staff: true })).status, 200);
    assert.deepEqual(await plans(one.token), ['op1']);
    assert.equal((await ctx.call('PUT', '/api/finance/clients/inconnu/installment-plans/op3', { staff: true })).status, 404);
  } finally { await ctx.close(); }
});
test('the plan is signed first, then each deposit recorded by staff is validated by the client', async () => {
  const ctx = await setup();
  try {
    const one = await ctx.openAccount('c1');
    const two = await ctx.openAccount('c2');
    const operation = ctx.prisma.scheduled_operations.rows[0];
    operation.paymentPlan = { ...operation.paymentPlan, purpose: 'Bus <b>920</b>', debtor: 'RBE', creditor: 'Client Un', payment: 'Espèces', date: '2026-12-15' };
    operation.scheduled_operation_payments.push({ id: 'pay1', paidAt: new Date(), period: '2027-01-01', amount: 40 });
    const body = { signerName: 'Jean Client', consent: true, password: 'MotDePasse-c1-42' };
    const list = async () => (await ctx.call('GET', '/api/client-portal/installments', { token: one.token })).data.plans[0];

    const before = await list();
    assert.deepEqual([before.signature, before.canSign, 'installments' in before, 'payments' in before], [null, true, false, false]);
    const document = await ctx.call('GET', '/api/client-portal/installments/op1/document', { token: one.token });
    assert.match(document.data.html, /Échéancier de règlement/);
    assert.equal(document.data.html.includes('<b>920</b>'), false);
    assert.equal((await ctx.call('GET', '/api/client-portal/installments/op2/document', { token: one.token })).status, 404);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/payments/pay1/validate', { token: one.token, body })).status, 409, 'plan not signed yet');
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/sign', { token: one.token, body: { ...body, password: 'faux' } })).status, 401);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/sign', { token: two.token, body: { ...body, password: 'MotDePasse-c2-42' } })).status, 404);

    const signed = await ctx.call('POST', '/api/client-portal/installments/op1/sign', { token: one.token, body });
    assert.equal(signed.status, 201);
    assert.deepEqual([signed.data.plan.signature.signerName, signed.data.plan.installments.length, signed.data.plan.pendingValidationAmount], ['Jean Client', 1, 40]);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/sign', { token: one.token, body })).status, 409);
    const proof = await ctx.call('GET', '/api/client-portal/installments/op1/document', { token: one.token });
    assert.match(proof.data.html, /Signé électroniquement par <b>Jean Client<\/b>/);
    assert.equal(proof.data.html.includes('Mention manuscrite'), false);

    assert.match((await ctx.call('GET', '/api/client-portal/installments/op1/payments/pay1/document', { token: one.token })).data.html, /40,00/);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/payments/inconnu/validate', { token: one.token, body })).status, 404);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/payments/pay1/validate', { token: two.token, body: { ...body, password: 'MotDePasse-c2-42' } })).status, 404);
    const validated = await ctx.call('POST', '/api/client-portal/installments/op1/payments/pay1/validate', { token: one.token, body });
    assert.equal(validated.status, 201);
    assert.deepEqual([validated.data.plan.payments[0].validation.mention, validated.data.plan.pendingValidationAmount], ['Dépôt validé', 0]);
    assert.equal((await ctx.call('POST', '/api/client-portal/installments/op1/payments/pay1/validate', { token: one.token, body })).status, 409);
    assert.deepEqual(ctx.prisma.clientDocumentSignature.rows.map((row) => [row.documentType, row.documentId, row.documentAmount]), [['INSTALLMENT', 'op1', 100], ['DEPOSIT', 'pay1', 40]]);

    const staff = await ctx.call('GET', '/api/finance/clients/c1/installment-plans', { staff: true });
    assert.deepEqual([staff.data.shared[0].signature.signerName, staff.data.shared[0].payments[0].validation.signerName], ['Jean Client', 'Jean Client']);
  } finally { await ctx.close(); }
});