/**
 * Espace client (site externe) : règles pures, sans accès base ni réseau.
 * Les jetons clients sont signés avec une clé dérivée, distincte de celle d'URBEX :
 * un jeton client n'est jamais accepté par l'authentification interne, et inversement.
 */

import crypto from 'crypto';

export const CLIENT_TOKEN_HEADER = 'x-client-token';
export const CLIENT_SESSION_SECONDS = 12 * 60 * 60;
export const TEMPORARY_PASSWORD_DAYS = 7;
export const MAX_AVATAR_BYTES = 1024 * 1024;
export const MIN_PASSWORD_LENGTH = 10;

export class ClientPortalError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const base64url = (value) => Buffer.from(value).toString('base64url');

export const deriveClientTokenKey = (secret) => {
  if (!secret) throw new Error('Secret de signature manquant.');
  return crypto.createHmac('sha256', String(secret)).update('rbe-client-portal-v1').digest();
};

export const createClientToken = (key, account, now = Date.now()) => {
  const payload = base64url(JSON.stringify({
    aud: 'client-portal',
    sub: account.id,
    cid: account.clientId,
    ver: account.tokenVersion,
    exp: Math.floor(now / 1000) + CLIENT_SESSION_SECONDS,
  }));
  const signature = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${signature}`;
};

export const verifyClientToken = (key, token, now = Date.now()) => {
  const [payload, signature, extra] = String(token || '').split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', key).update(payload).digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.aud !== 'client-portal' || !data.sub || !data.cid) return null;
    if (!Number.isFinite(data.exp) || data.exp * 1000 <= now) return null;
    return data;
  } catch {
    return null;
  }
};

// Sans 0/O ni 1/I/L : l'identifiant et le mot de passe provisoire sont recopiés depuis un e-mail.
const READABLE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const randomReadable = (length) => Array.from({ length }, () => READABLE[crypto.randomInt(READABLE.length)]).join('');

export const generateClientIdentifier = () => `RBE-${randomReadable(6)}`;

export const generateTemporaryPassword = () => {
  const pick = (alphabet, length) => Array.from({ length }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `${pick('ABCDEFGHJKMNPQRSTUVWXYZ', 4)}-${pick('abcdefghjkmnpqrstuvwxyz', 4)}-${pick('23456789', 4)}!`;
};

export const normalizeLogin = (value) => String(value || '').trim().toLowerCase().slice(0, 200);

export const isValidEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '')) && String(value).length <= 200;

export const validateNewPassword = (password, { current, identifier } = {}) => {
  const value = typeof password === 'string' ? password : '';
  if (value.length < MIN_PASSWORD_LENGTH) return `Le mot de passe doit contenir au moins ${MIN_PASSWORD_LENGTH} caractères.`;
  if (value.length > 200) return 'Le mot de passe est trop long.';
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value)) return 'Le mot de passe doit contenir une majuscule, une minuscule et un chiffre.';
  if (current && value === current) return 'Choisissez un mot de passe différent du mot de passe provisoire.';
  if (identifier && value.toLowerCase().includes(String(identifier).toLowerCase())) return 'Le mot de passe ne doit pas contenir votre identifiant.';
  return null;
};

export const temporaryPasswordExpiry = (now = new Date()) => new Date(now.getTime() + TEMPORARY_PASSWORD_DAYS * 86400000);

export const isTemporaryPasswordExpired = (account, now = new Date()) =>
  Boolean(account?.mustChangePassword && account.temporaryPasswordExpiresAt && new Date(account.temporaryPasswordExpiresAt) <= now);

const AVATAR_TYPES = [
  { mime: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/webp', test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];

/** Le type est déduit du contenu du fichier, jamais de ce que le navigateur annonce. */
export const parseAvatarDataUrl = (dataUrl) => {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
  if (!match) throw new ClientPortalError('Image invalide.');
  const buffer = Buffer.from(match[1], 'base64');
  if (!buffer.length) throw new ClientPortalError('Image vide.');
  if (buffer.length > MAX_AVATAR_BYTES) throw new ClientPortalError('La photo doit faire moins de 1 Mo.', 413);
  const type = AVATAR_TYPES.find((candidate) => candidate.test(buffer));
  if (!type) throw new ClientPortalError('Format non pris en charge : utilisez une image PNG, JPEG ou WebP.');
  return { buffer, mime: type.mime };
};

export const avatarToDataUrl = (account) =>
  account?.avatar && account.avatarMime ? `data:${account.avatarMime};base64,${Buffer.from(account.avatar).toString('base64')}` : null;

const text = (value, max) => {
  const cleaned = String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
  return cleaned || null;
};

/** Seules les coordonnées sont modifiables par le client : ni raison sociale, ni SIRET, ni conditions de paiement. */
export const sanitizeContactUpdate = (body = {}) => {
  const data = {};
  if (body.email !== undefined) {
    const email = String(body.email || '').trim().toLowerCase();
    if (!isValidEmail(email)) throw new ClientPortalError('Adresse e-mail invalide.');
    data.email = email;
  }
  if (body.phone !== undefined) {
    const phone = text(body.phone, 40);
    if (phone && !/^[+\d][\d .()-]{5,}$/.test(phone)) throw new ClientPortalError('Numéro de téléphone invalide.');
    data.phone = phone;
  }
  if (body.address !== undefined) data.address = text(body.address, 400);
  return data;
};

const statusOf = (doc) => (doc.type === 'INVOICE' ? doc.invoiceStatus : doc.quoteStatus) || 'DRAFT';

/** Un brouillon n'a pas encore été adressé au client : il reste invisible dans son espace. */
export const isClientVisibleDocument = (doc) => Boolean(doc) && ['QUOTE', 'INVOICE'].includes(doc.type) && statusOf(doc) !== 'DRAFT';

// ----- Signature électronique -----

export const SIGNATURE_TERMS_VERSION = '2027-01';

const SIGNABLE_STATUSES = { QUOTE: ['SENT', 'RENEGOTIATED'], INVOICE: ['SENT', 'PENDING_PAYMENT'] };

/** Un document se signe une seule fois, tant qu'il attend la réponse du client. */
export const canClientSign = (doc, signature) =>
  isClientVisibleDocument(doc) && !signature && (SIGNABLE_STATUSES[doc.type] || []).includes(statusOf(doc));

export const signatureMention = (doc) => (doc.type === 'INVOICE' ? 'Facture reçue et acceptée' : 'Bon pour accord');

export const sha256Hex = (value) => crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

export const sanitizeSignatureInput = (body = {}) => {
  const signerName = text(body.signerName, 120);
  if (!signerName || signerName.length < 3 || !/\p{L}/u.test(signerName)) throw new ClientPortalError('Saisissez votre nom et votre prénom.');
  if (body.consent !== true) throw new ClientPortalError('Cochez la case d’accord pour signer.');
  return { signerName, signerRole: text(body.signerRole, 120) };
};

export const presentSignature = (signature) => signature ? {
  signerName: signature.signerName,
  signerRole: signature.signerRole,
  mention: signature.mention,
  signedAt: signature.signedAt,
  documentSha256: signature.documentSha256,
} : null;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

const SIGNATURE_SLOT = /<div class="muted">Mention manuscrite[^<]*<\/div>/;

/**
 * Place la signature dans le cadre « Pour le Client » du document signé.
 * Un document sans ce cadre (ancien modèle) reçoit l'encadré en dessous.
 */
export const applySignature = (html, signature) => {
  const source = String(html ?? '');
  if (!signature) return source;
  if (!SIGNATURE_SLOT.test(source)) return source + renderSignatureBlock(signature);
  const date = new Date(signature.signedAt).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Paris' });
  return source.replace(SIGNATURE_SLOT, () => `<div style="font-size:10.5px;color:#0f172a;line-height:1.35;">
  <div style="font-weight:700;">« ${escapeHtml(signature.mention)} »</div>
  <div style="font-family:'Segoe Script','Brush Script MT','Lucida Handwriting',cursive;font-size:19px;line-height:1.25;margin:1px 0;">${escapeHtml(signature.signerName)}</div>
  <div>Signé électroniquement par <b>${escapeHtml(signature.signerName)}</b>${signature.signerRole ? `, ${escapeHtml(signature.signerRole)}` : ''}<br/>le ${escapeHtml(date)} (heure de Paris), depuis son Compte RBE</div>
  <div style="color:#64748b;font-size:7.5px;word-break:break-all;margin-top:2px;">SHA-256 : ${escapeHtml(signature.documentSha256)}</div>
</div>`);
};

const euro = (value) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(Number(value) || 0);
const dayLabel = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value).split('-').reverse().join('/') : String(value || ''));
const multiline = (value) => escapeHtml(value || '').replace(/\r?\n/g, '<br/>');
const SHEET = 'max-width:190mm;margin:auto;background:#fff;padding:18px;color:#1e293b;font:12px Arial,Helvetica,sans-serif;line-height:1.4;overflow-wrap:anywhere;';
const BOX = 'padding:10px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;';
const signatureSlot = (label, mention) => `<table style="width:100%;border-collapse:separate;margin-top:12px;"><tr><td class="box" style="border:1px dashed #cbd5e1;border-radius:8px;padding:10px;height:86px;vertical-align:top;">
  <div style="font-size:11.5px;font-weight:700;">${escapeHtml(label)}</div>
  <div class="muted">Mention manuscrite « ${escapeHtml(mention)} » + Date + Signature</div>
</td></tr></table>`;

/** Document de l'échéancier présenté au client pour signature (même contenu que l'échéancier établi dans URBEX). */
export const renderInstallmentDocument = (operation, clientName = '') => {
  const plan = operation.paymentPlan || {};
  const rows = Array.isArray(plan.installments) ? plan.installments : [];
  return `<article style="${SHEET}">
  <div style="font-size:16px;font-weight:800;color:#0f172a;">Association RétroBus Essonne</div>
  <div style="padding:10px;background:#fff1f2;border-left:4px solid #f43f5e;border-radius:8px;margin:10px 0;">
    <div style="font-size:18px;font-weight:700;color:#be003c;">Échéancier de règlement</div>
    N° ${escapeHtml(plan.reference)} · Date : ${escapeHtml(dayLabel(plan.date))}<div>${multiline(plan.purpose)}</div>
  </div>
  <table style="width:100%;border-collapse:separate;border-spacing:0;"><tr>
    <td style="${BOX}width:50%;vertical-align:top;"><div style="font-size:10px;text-transform:uppercase;">Débiteur — doit payer</div><b>${escapeHtml(plan.debtor)}</b><div>${multiline(plan.debtorDetails)}</div></td>
    <td style="width:10px;"></td>
    <td style="${BOX}width:50%;vertical-align:top;background:#0f172a;color:#fff;"><div style="font-size:10px;text-transform:uppercase;">Créancier — reçoit les paiements</div><b>${escapeHtml(plan.creditor)}</b><div>${multiline(plan.creditorDetails)}</div></td>
  </tr></table>
  <p>Règlement de la somme due par le débiteur au créancier, soumis à l'accord des deux parties.</p>
  <p><b>Somme due : ${escapeHtml(euro(plan.totalAmount))}</b> · ${rows.length} échéance(s)</p>
  <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
    <thead><tr style="background:#f8fafc;font-size:10px;text-transform:uppercase;text-align:left;"><th style="padding:5px 8px;">Échéance</th><th style="padding:5px 8px;">Date de règlement</th><th style="padding:5px 8px;text-align:right;">Montant</th></tr></thead>
    <tbody>${rows.map((row, index) => `<tr><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;">${index + 1} / ${rows.length}</td><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;">${escapeHtml(dayLabel(row.date))}</td><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${escapeHtml(euro(row.amount))}</td></tr>`).join('')}</tbody>
  </table>
  <div style="${BOX}"><b>Modalités de paiement</b><div>${multiline(plan.payment)}</div></div>
  ${String(plan.conditions || '').trim() ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#78350f;padding:10px;border-radius:8px;margin-top:10px;"><b>Conditions particulières</b><div>${multiline(plan.conditions)}</div></div>` : ''}
  ${signatureSlot(`Signature du client${clientName ? ` (${clientName})` : ''}`, 'Bon pour accord')}
  <div style="text-align:center;border-top:1px solid #f1f5f9;margin-top:12px;padding-top:6px;color:#64748b;font-size:10px;">Échéancier de règlement · RétroBus Essonne<br/>Ce document ne constitue pas un justificatif de paiement.</div>
</article>`;
};

/** Attestation d'un dépôt enregistré par l'association, que le client valide par sa signature. */
export const renderDepositDocument = (operation, payment, clientName = '') => {
  const plan = operation.paymentPlan || {};
  return `<article style="${SHEET}">
  <div style="font-size:16px;font-weight:800;color:#0f172a;">Association RétroBus Essonne</div>
  <div style="padding:10px;background:#f0fdf4;border-left:4px solid #16a34a;border-radius:8px;margin:10px 0;">
    <div style="font-size:18px;font-weight:700;color:#166534;">Validation d'un dépôt</div>
    Échéancier n° ${escapeHtml(plan.reference)}<div>${multiline(plan.purpose)}</div>
  </div>
  <p>Montant du dépôt : <b>${escapeHtml(euro(payment.amount))}</b><br/>Date du dépôt : <b>${escapeHtml(dayLabel(payment.period))}</b></p>
  <p>Débiteur : ${escapeHtml(plan.debtor)}<br/>Créancier : ${escapeHtml(plan.creditor)}</p>
  <div style="${BOX}"><b>Modalités de paiement</b><div>${multiline(plan.payment)}</div></div>
  <p>En signant, le client confirme que ce dépôt a bien eu lieu, pour ce montant et à cette date, au titre de l'échéancier ci-dessus.</p>
  ${signatureSlot(`Signature du client${clientName ? ` (${clientName})` : ''}`, 'Dépôt validé')}
</article>`;
};

/** Encadré ajouté sous le document signé (affichage et impression). */
export const renderSignatureBlock = (signature) => {
  if (!signature) return '';
  const date = new Date(signature.signedAt).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Paris' });
  return `<div style="margin:24px auto 0;max-width:840px;padding:14px 18px;border:1.5px solid #0f172a;border-radius:10px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#0f172a;background:#fff;page-break-inside:avoid;">
  <div style="font-weight:700;font-size:13px;margin-bottom:6px;">Signature électronique — ${escapeHtml(signature.mention)}</div>
  <div style="font-family:'Segoe Script','Brush Script MT','Lucida Handwriting',cursive;font-size:24px;margin:4px 0 8px;">${escapeHtml(signature.signerName)}</div>
  <div>Signé par <b>${escapeHtml(signature.signerName)}</b>${signature.signerRole ? `, ${escapeHtml(signature.signerRole)}` : ''}, le ${escapeHtml(date)} (heure de Paris), depuis son Compte RBE.</div>
  <div style="margin-top:6px;color:#475569;font-size:10.5px;word-break:break-all;">Empreinte SHA-256 du document signé : ${escapeHtml(signature.documentSha256)}</div>
</div>`;
};

const depositOf = (doc) => {
  try { return Math.max(0, Number(JSON.parse(doc.pricingData || '{}')?.deposit) || 0); } catch { return 0; }
};

export const presentClientDocument = (doc, signature = null) => {
  const amount = Number(doc.amount) || 0;
  const status = statusOf(doc);
  const paid = status === 'PAID' ? amount : Math.min(amount, Math.max(Number(doc.amountPaid) || 0, depositOf(doc)));
  return {
    signature: presentSignature(signature),
    canSign: canClientSign(doc, signature),
    id: doc.id,
    type: doc.type,
    number: doc.number,
    title: doc.title,
    date: doc.date,
    dueDate: doc.dueDate,
    status,
    amount,
    amountPaid: doc.type === 'INVOICE' ? paid : null,
    amountDue: doc.type === 'INVOICE' && !['CANCELLED', 'CANCELED'].includes(status) ? Math.max(0, Math.round((amount - paid) * 100) / 100) : null,
  };
};

/**
 * signatures : Map (identifiant de l'échéancier ou du paiement -> signature).
 * Tant que le client n'a pas signé l'échéancier, le suivi des règlements n'est pas communiqué.
 */
export const presentClientInstallmentPlan = (operation, payments = [], signatures = new Map()) => {
  const plan = operation.paymentPlan || {};
  const total = Number(plan.totalAmount ?? operation.totalAmount) || 0;
  const paid = payments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  let remainingPaid = Math.round(paid * 100);
  const signature = signatures.get(operation.id) || null;
  const deposits = payments
    .map((payment) => ({ id: payment.id, paidAt: payment.paidAt, period: payment.period, amount: Number(payment.amount) || 0, validation: presentSignature(signatures.get(payment.id)) }))
    .sort((a, b) => String(a.period).localeCompare(String(b.period)) || new Date(a.paidAt) - new Date(b.paidAt));
  return {
    id: operation.id,
    reference: plan.reference || '',
    purpose: plan.purpose || operation.description || '',
    date: plan.date || null,
    signature: presentSignature(signature),
    canSign: !signature,
    pendingValidationAmount: Math.round(deposits.filter((deposit) => !deposit.validation).reduce((sum, deposit) => sum + deposit.amount, 0) * 100) / 100,
    payment: plan.payment || '',
    conditions: plan.conditions || '',
    totalAmount: total,
    paidAmount: Math.round(paid * 100) / 100,
    remainingAmount: Math.max(0, Math.round((total - paid) * 100) / 100),
    installments: (plan.installments || []).map((row) => {
      const cents = Math.round(Number(row.amount) * 100);
      const covered = Math.min(cents, Math.max(0, remainingPaid));
      remainingPaid -= covered;
      return { date: row.date, amount: cents / 100, paidAmount: covered / 100, settled: cents > 0 && covered >= cents };
    }),
    payments: deposits,
  };
};

export const presentAccountForAdmin = (account) => account ? {
  identifier: account.identifier,
  email: account.email,
  isActive: account.isActive,
  mustChangePassword: account.mustChangePassword,
  temporaryPasswordExpiresAt: account.temporaryPasswordExpiresAt,
  temporaryPasswordExpired: isTemporaryPasswordExpired(account),
  lastLoginAt: account.lastLoginAt,
  createdAt: account.createdAt,
} : null;
