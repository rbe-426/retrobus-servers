import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ClientPortalError, CLIENT_SESSION_SECONDS, createClientToken, deriveClientTokenKey, generateClientIdentifier,
  generateTemporaryPassword, isClientVisibleDocument, isTemporaryPasswordExpired, parseAvatarDataUrl,
  presentClientDocument, presentClientInstallmentPlan, sanitizeContactUpdate, validateNewPassword, verifyClientToken,
} from '../src/lib/clientPortal.js';
import { createToken, verifyToken } from '../src/lib/tokenService.js';
import tokenService from '../src/lib/tokenService.js';

const account = { id: 'acc-1', clientId: 'client-1', tokenVersion: 3 };
const key = deriveClientTokenKey('secret-de-test');

test('a client token round-trips and carries the account, client and version', () => {
  const now = Date.UTC(2027, 0, 1);
  const data = verifyClientToken(key, createClientToken(key, account, now), now + 1000);
  assert.deepEqual({ sub: data.sub, cid: data.cid, ver: data.ver }, { sub: 'acc-1', cid: 'client-1', ver: 3 });
});

test('expired, tampered and foreign-key tokens are rejected', () => {
  const now = Date.UTC(2027, 0, 1);
  const token = createClientToken(key, account, now);
  assert.equal(verifyClientToken(key, token, now + CLIENT_SESSION_SECONDS * 1000), null);
  const [payload, signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), cid: 'client-2' })).toString('base64url');
  assert.equal(verifyClientToken(key, `${forged}.${signature}`, now), null);
  assert.equal(verifyClientToken(deriveClientTokenKey('autre-secret'), token, now), null);
  for (const value of ['', 'abc', 'a.b.c', null]) assert.equal(verifyClientToken(key, value, now), null);
});

test('client tokens and internal URBEX tokens never validate each other', () => {
  const clientKey = deriveClientTokenKey(tokenService.TOKEN_SECRET);
  assert.equal(verifyToken(createClientToken(clientKey, account)), null);
  const internal = createToken({ userId: 'acc-1', email: 'x@y.fr', role: 'ADMIN', aud: 'client-portal', sub: 'acc-1', cid: 'client-1' });
  assert.equal(verifyClientToken(clientKey, internal), null);
  const [, payload, signature] = internal.split('.');
  assert.equal(verifyClientToken(clientKey, `${payload}.${signature}`), null);
});

test('generated credentials are readable and pass the password policy', () => {
  for (let i = 0; i < 50; i++) {
    assert.match(generateClientIdentifier(), /^RBE-[A-HJKMNP-Z2-9]{6}$/);
    const password = generateTemporaryPassword();
    assert.equal(validateNewPassword(password), null, password);
  }
});

test('the new password must be strong and differ from the temporary one', () => {
  assert.match(validateNewPassword('court1A'), /au moins/);
  assert.match(validateNewPassword('toutenminuscules1'), /majuscule/);
  assert.match(validateNewPassword('Provisoire-1234', { current: 'Provisoire-1234' }), /différent/);
  assert.match(validateNewPassword('Xrbe-abc234-Zz9', { identifier: 'RBE-ABC234' }), /identifiant/);
  assert.equal(validateNewPassword('UnVraiMotDePasse42', { current: 'Provisoire-1234', identifier: 'RBE-ABC234' }), null);
});

test('a temporary password expires, a chosen password does not', () => {
  const past = new Date(Date.now() - 1000);
  assert.equal(isTemporaryPasswordExpired({ mustChangePassword: true, temporaryPasswordExpiresAt: past }), true);
  assert.equal(isTemporaryPasswordExpired({ mustChangePassword: false, temporaryPasswordExpiresAt: past }), false);
  assert.equal(isTemporaryPasswordExpired({ mustChangePassword: true, temporaryPasswordExpiresAt: new Date(Date.now() + 60000) }), false);
});

test('avatar type comes from the file content, not from the declared type', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  assert.equal(parseAvatarDataUrl(`data:image/jpeg;base64,${png.toString('base64')}`).mime, 'image/png');
  const html = Buffer.from('<svg onload="alert(1)"></svg>');
  assert.throws(() => parseAvatarDataUrl(`data:image/png;base64,${html.toString('base64')}`), ClientPortalError);
  assert.throws(() => parseAvatarDataUrl('data:text/html;base64,PGI+'), ClientPortalError);
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1024 * 1024)]);
  assert.throws(() => parseAvatarDataUrl(`data:image/jpeg;base64,${big.toString('base64')}`), (error) => error.status === 413);
});

test('a client can only change contact details', () => {
  const data = sanitizeContactUpdate({ email: ' Nouveau@Exemple.FR ', phone: '01 23 45 67 89', address: ' 1 rue X ', name: 'Autre', siret: '123', paymentTerms: '0', status: 'ACTIVE' });
  assert.deepEqual(data, { email: 'nouveau@exemple.fr', phone: '01 23 45 67 89', address: '1 rue X' });
  assert.throws(() => sanitizeContactUpdate({ email: 'pas-un-email' }), ClientPortalError);
  assert.throws(() => sanitizeContactUpdate({ phone: '<script>' }), ClientPortalError);
  assert.deepEqual(sanitizeContactUpdate({ phone: '' }), { phone: null });
});

test('drafts stay hidden and internal fields never leave the server', () => {
  assert.equal(isClientVisibleDocument({ type: 'QUOTE', quoteStatus: 'DRAFT' }), false);
  assert.equal(isClientVisibleDocument({ type: 'QUOTE', quoteStatus: null }), false);
  assert.equal(isClientVisibleDocument({ type: 'INVOICE', invoiceStatus: 'DRAFT', quoteStatus: 'SENT' }), false);
  assert.equal(isClientVisibleDocument({ type: 'QUOTE', quoteStatus: 'SENT' }), true);
  const shown = presentClientDocument({
    id: 'd1', type: 'INVOICE', number: 'F-1', title: 'Transport', date: new Date(), dueDate: null, amount: 1000, amountPaid: 0,
    invoiceStatus: 'DEPOSIT_PAID', pricingData: JSON.stringify({ deposit: 300 }), internalNotes: 'secret', htmlContent: '<b>x</b>', createdBy: 'a@b.fr', clientId: 'c1',
  });
  assert.deepEqual(Object.keys(shown).sort(), ['amount', 'amountDue', 'amountPaid', 'canSign', 'date', 'dueDate', 'id', 'number', 'signature', 'status', 'title', 'type']);
  assert.equal(shown.amountPaid, 300);
  assert.equal(shown.amountDue, 700);
  assert.equal(presentClientDocument({ type: 'INVOICE', amount: 500, amountPaid: 0, invoiceStatus: 'PAID' }).amountDue, 0);
  assert.equal(presentClientDocument({ type: 'QUOTE', amount: 500, quoteStatus: 'SENT' }).amountDue, null);
});

test('installment payments settle the oldest instalments first, without proof files', () => {
  const plan = presentClientInstallmentPlan(
    { id: 'op1', totalAmount: 300, paymentPlan: { reference: 'ECH-1', purpose: 'Facture F-1', totalAmount: '300.00', installments: [{ date: '2027-01-10', amount: '100.00' }, { date: '2027-02-10', amount: '100.00' }, { date: '2027-03-10', amount: '100.00' }] } },
    [{ paidAt: '2027-01-09', period: '2027-01-10', amount: 150, attachmentDataUrl: 'data:application/pdf;base64,AAAA', fileName: 'rib.pdf' }],
  );
  assert.deepEqual(plan.installments.map((row) => [row.paidAmount, row.settled]), [[100, true], [50, false], [0, false]]);
  assert.equal(plan.remainingAmount, 150);
  assert.deepEqual(Object.keys(plan.payments[0]).sort(), ['amount', 'id', 'paidAt', 'period', 'validation']);
});
