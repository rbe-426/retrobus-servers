/**
 * Espace client du site externe.
 * - /api/client-portal/*            : routes du client (jeton dédié, en-tête X-Client-Token)
 * - /api/finance/clients/:id/portal-access : gestion de l'accès depuis URBEX (session interne)
 */

import { Router } from 'express';
import { randomUUID } from 'crypto';
import rateLimit from 'express-rate-limit';
import { hashPasswordForStorage, verifyPassword } from '../lib/passwordUtils.js';
import {
  CLIENT_TOKEN_HEADER, ClientPortalError, SIGNATURE_TERMS_VERSION, applySignature, avatarToDataUrl, canClientSign, createClientToken, generateClientIdentifier,
  generateTemporaryPassword, isClientVisibleDocument, isTemporaryPasswordExpired, isValidEmail, normalizeLogin,
  parseAvatarDataUrl, presentAccountForAdmin, presentClientDocument, presentClientInstallmentPlan, presentSignature, renderDepositDocument, renderInstallmentDocument,
  sanitizeContactUpdate, sanitizeSignatureInput, sha256Hex, signatureMention, temporaryPasswordExpiry, validateNewPassword, verifyClientToken,
} from '../lib/clientPortal.js';

const DOCUMENT_LIST_FIELDS = {
  id: true, type: true, number: true, title: true, date: true, dueDate: true, amount: true, amountPaid: true,
  quoteStatus: true, invoiceStatus: true, pricingData: true,
};

const fail = (res, error, fallback) => {
  if (error instanceof ClientPortalError) return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  console.error(`❌ Espace client : ${fallback} —`, error.message);
  return res.status(500).json({ error: fallback });
};

export function createClientPortalRouters({ prisma, requireAuth, tokenKey, sendAccessEmail, auditLog = () => {} }) {
  const portal = Router();
  const admin = Router();

  // Une seule clé par identifiant : derrière le proxy, toutes les adresses IP se confondent.
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 8,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `client-portal:${normalizeLogin(req.body?.identifier) || 'vide'}`,
    handler: (_req, res) => res.status(429).json({ error: 'Trop de tentatives. Réessayez dans 15 minutes.' }),
  });

  const accountProfile = async (account) => {
    const client = await prisma.financeClient.findUnique({
      where: { id: account.clientId },
      select: { name: true, company: true, type: true, email: true, phone: true, address: true, contacts: true },
    });
    const { contacts, ...details } = client || {};
    // Interlocuteur : la personne nommée sur la fiche d'une société, sinon le premier contact enregistré.
    const firstContact = Array.isArray(contacts) ? String(contacts.find((contact) => contact?.name)?.name || '').trim() : '';
    const contactName = details.company && details.name && details.name !== details.company ? details.name : firstContact;
    return {
      identifier: account.identifier,
      mustChangePassword: account.mustChangePassword,
      avatar: avatarToDataUrl(account),
      client: client ? { ...details, contactName: contactName || null } : null,
    };
  };

  const requireClient = ({ allowPasswordChange = false } = {}) => async (req, res, next) => {
    try {
      const data = verifyClientToken(tokenKey, req.get(CLIENT_TOKEN_HEADER));
      if (!data) return res.status(401).json({ error: 'Session expirée. Reconnectez-vous.', code: 'SESSION_EXPIRED' });
      const account = await prisma.clientPortalAccount.findUnique({ where: { id: data.sub } });
      if (!account || !account.isActive || account.clientId !== data.cid || account.tokenVersion !== data.ver) {
        return res.status(401).json({ error: 'Session expirée. Reconnectez-vous.', code: 'SESSION_EXPIRED' });
      }
      if (account.mustChangePassword && !allowPasswordChange) {
        return res.status(403).json({ error: 'Choisissez d’abord votre mot de passe.', code: 'PASSWORD_CHANGE_REQUIRED' });
      }
      req.clientAccount = account;
      next();
    } catch (error) {
      fail(res, error, 'Vérification de session impossible.');
    }
  };

  portal.post('/login', loginLimiter, async (req, res) => {
    const invalid = () => res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    try {
      const login = normalizeLogin(req.body?.identifier);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!login || !password) return res.status(400).json({ error: 'Identifiant et mot de passe requis.' });

      const account = await prisma.clientPortalAccount.findFirst({
        where: { OR: [{ identifier: { equals: login, mode: 'insensitive' } }, { email: { equals: login, mode: 'insensitive' } }] },
      });
      if (!account || !account.isActive || !verifyPassword(password, account.passwordHash)) {
        auditLog('CLIENT_PORTAL_LOGIN_FAILED', login, { known: Boolean(account) }, 'failed');
        return invalid();
      }
      // Révélé seulement à qui connaît le mot de passe provisoire : aucune information pour un tiers.
      if (isTemporaryPasswordExpired(account)) {
        return res.status(403).json({ error: 'Votre mot de passe provisoire a expiré. Contactez l’association pour en recevoir un nouveau.', code: 'TEMPORARY_PASSWORD_EXPIRED' });
      }
      await prisma.clientPortalAccount.update({ where: { id: account.id }, data: { lastLoginAt: new Date() } });
      auditLog('CLIENT_PORTAL_LOGIN_SUCCESS', account.identifier, { clientId: account.clientId }, 'success');
      res.json({ token: createClientToken(tokenKey, account), account: await accountProfile(account) });
    } catch (error) {
      fail(res, error, 'Connexion impossible pour le moment.');
    }
  });

  portal.post('/password', requireClient({ allowPasswordChange: true }), async (req, res) => {
    try {
      const account = req.clientAccount;
      const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const next = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (!verifyPassword(current, account.passwordHash)) return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
      const problem = validateNewPassword(next, { current, identifier: account.identifier });
      if (problem) return res.status(400).json({ error: problem });
      // Le changement de version invalide toutes les sessions ouvertes avec l'ancien mot de passe.
      const updated = await prisma.clientPortalAccount.update({
        where: { id: account.id },
        data: {
          passwordHash: hashPasswordForStorage(next), mustChangePassword: false, temporaryPasswordExpiresAt: null,
          tokenVersion: { increment: 1 }, updatedAt: new Date(),
        },
      });
      auditLog('CLIENT_PORTAL_PASSWORD_CHANGED', account.identifier, { clientId: account.clientId }, 'success');
      res.json({ token: createClientToken(tokenKey, updated), account: await accountProfile(updated) });
    } catch (error) {
      fail(res, error, 'Modification du mot de passe impossible.');
    }
  });

  portal.get('/me', requireClient({ allowPasswordChange: true }), async (req, res) => {
    try {
      res.json({ account: await accountProfile(req.clientAccount) });
    } catch (error) {
      fail(res, error, 'Chargement du compte impossible.');
    }
  });

  portal.put('/me', requireClient(), async (req, res) => {
    try {
      const account = req.clientAccount;
      const data = sanitizeContactUpdate(req.body);
      if (!Object.keys(data).length) return res.status(400).json({ error: 'Aucune information à modifier.' });
      if (data.email) {
        const taken = await prisma.clientPortalAccount.findFirst({
          where: { id: { not: account.id }, email: { equals: data.email, mode: 'insensitive' } }, select: { id: true },
        });
        if (taken) return res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée par un autre compte.' });
      }
      const [, updated] = await prisma.$transaction([
        prisma.financeClient.update({ where: { id: account.clientId }, data: { ...data, updatedAt: new Date() } }),
        prisma.clientPortalAccount.update({ where: { id: account.id }, data: { ...(data.email ? { email: data.email } : {}), updatedAt: new Date() } }),
      ]);
      auditLog('CLIENT_PORTAL_CONTACT_UPDATED', account.identifier, { fields: Object.keys(data) }, 'success');
      res.json({ account: await accountProfile(updated) });
    } catch (error) {
      fail(res, error, 'Enregistrement des coordonnées impossible.');
    }
  });

  portal.put('/avatar', requireClient(), async (req, res) => {
    try {
      const { buffer, mime } = parseAvatarDataUrl(req.body?.dataUrl);
      const updated = await prisma.clientPortalAccount.update({
        where: { id: req.clientAccount.id }, data: { avatar: buffer, avatarMime: mime, updatedAt: new Date() },
      });
      res.json({ avatar: avatarToDataUrl(updated) });
    } catch (error) {
      fail(res, error, 'Enregistrement de la photo impossible.');
    }
  });

  portal.delete('/avatar', requireClient(), async (req, res) => {
    try {
      await prisma.clientPortalAccount.update({ where: { id: req.clientAccount.id }, data: { avatar: null, avatarMime: null, updatedAt: new Date() } });
      res.json({ avatar: null });
    } catch (error) {
      fail(res, error, 'Suppression de la photo impossible.');
    }
  });

  portal.get('/documents', requireClient(), async (req, res) => {
    try {
      const documents = await prisma.financial_documents.findMany({
        where: { clientId: req.clientAccount.clientId, type: { in: ['QUOTE', 'INVOICE'] } },
        orderBy: { date: 'desc' },
        select: DOCUMENT_LIST_FIELDS,
      });
      const signatures = await prisma.clientDocumentSignature.findMany({ where: { clientId: req.clientAccount.clientId } });
      const byDocument = new Map(signatures.map((signature) => [signature.documentId, signature]));
      res.json({ documents: documents.filter(isClientVisibleDocument).map((document) => presentClientDocument(document, byDocument.get(document.id))) });
    } catch (error) {
      fail(res, error, 'Chargement des documents impossible.');
    }
  });

  const findOwnDocument = (req) => prisma.financial_documents.findFirst({
    // Le filtre sur le client fait partie de la requête : un identifiant deviné ne renvoie rien.
    where: { id: String(req.params.id), clientId: req.clientAccount.clientId },
    select: { ...DOCUMENT_LIST_FIELDS, htmlContent: true },
  });

  portal.get('/documents/:id', requireClient(), async (req, res) => {
    try {
      const document = await findOwnDocument(req);
      if (!isClientVisibleDocument(document)) return res.status(404).json({ error: 'Document introuvable.' });
      const signature = await prisma.clientDocumentSignature.findUnique({ where: { documentId: document.id } });
      res.set('Cache-Control', 'private, no-store');
      res.json({
        document: presentClientDocument(document, signature),
        // Une fois signé, c'est la version signée qui fait foi, même si le document a été modifié depuis.
        html: signature ? applySignature(signature.documentHtml, signature) : document.htmlContent || '',
        modifiedSinceSignature: Boolean(signature) && sha256Hex(document.htmlContent) !== signature.documentSha256,
      });
    } catch (error) {
      fail(res, error, 'Chargement du document impossible.');
    }
  });

  portal.post('/documents/:id/sign', requireClient(), async (req, res) => {
    try {
      const account = req.clientAccount;
      const input = sanitizeSignatureInput(req.body);
      // Ressaisie du mot de passe : la signature est rattachée à une identification faite à l'instant.
      if (!verifyPassword(typeof req.body?.password === 'string' ? req.body.password : '', account.passwordHash)) {
        return res.status(401).json({ error: 'Mot de passe incorrect.' });
      }
      const document = await findOwnDocument(req);
      if (!isClientVisibleDocument(document)) return res.status(404).json({ error: 'Document introuvable.' });
      const existing = await prisma.clientDocumentSignature.findUnique({ where: { documentId: document.id } });
      if (existing) return res.status(409).json({ error: 'Ce document est déjà signé.' });
      if (!canClientSign(document, null)) return res.status(409).json({ error: 'Ce document n’est plus en attente de signature.' });
      if (!document.htmlContent) return res.status(409).json({ error: 'Ce document n’a pas de version consultable à signer. Contactez l’association.' });

      const data = {
        id: randomUUID(), documentId: document.id, clientId: account.clientId, accountId: account.id,
        documentType: document.type, documentNumber: document.number, documentAmount: Number(document.amount) || 0,
        signerName: input.signerName, signerRole: input.signerRole, mention: signatureMention(document),
        termsVersion: SIGNATURE_TERMS_VERSION, signedAt: new Date(),
        documentHtml: document.htmlContent, documentSha256: sha256Hex(document.htmlContent),
        ipAddress: String(req.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64) || String(req.ip || '').slice(0, 64) || null,
        userAgent: String(req.get('user-agent') || '').slice(0, 400) || null,
      };
      let signature;
      try {
        [signature] = await prisma.$transaction([
          prisma.clientDocumentSignature.create({ data }),
          // Un devis signé devient « Accepté » ; une facture garde son statut de paiement.
          ...(document.type === 'QUOTE' ? [prisma.financial_documents.update({ where: { id: document.id }, data: { quoteStatus: 'ACCEPTED', updatedAt: new Date() } })] : []),
        ]);
      } catch (error) {
        if (error?.code === 'P2002') return res.status(409).json({ error: 'Ce document est déjà signé.' });
        throw error;
      }
      auditLog('CLIENT_PORTAL_DOCUMENT_SIGNED', account.identifier, { documentId: document.id, number: document.number, sha256: data.documentSha256 }, 'success');
      res.status(201).json({
        document: presentClientDocument({ ...document, ...(document.type === 'QUOTE' ? { quoteStatus: 'ACCEPTED' } : {}) }, signature),
        html: applySignature(signature.documentHtml, signature),
      });
    } catch (error) {
      fail(res, error, 'Signature impossible pour le moment.');
    }
  });

  // ----- Échéanciers partagés : signature de l'échéancier, puis validation de chaque dépôt -----

  const PAYMENT_FIELDS = { id: true, paidAt: true, period: true, amount: true };

  // Vérifie la saisie et le mot de passe puis prépare la preuve. Renvoie null après avoir répondu en cas de refus.
  const prepareSignature = (req, res, { documentId, type, number, amount, mention, html }) => {
    const input = sanitizeSignatureInput(req.body);
    if (!verifyPassword(typeof req.body?.password === 'string' ? req.body.password : '', req.clientAccount.passwordHash)) {
      res.status(401).json({ error: 'Mot de passe incorrect.' });
      return null;
    }
    return {
      id: randomUUID(), documentId, clientId: req.clientAccount.clientId, accountId: req.clientAccount.id,
      documentType: type, documentNumber: String(number || ''), documentAmount: Number(amount) || 0,
      signerName: input.signerName, signerRole: input.signerRole, mention,
      termsVersion: SIGNATURE_TERMS_VERSION, signedAt: new Date(),
      documentHtml: html, documentSha256: sha256Hex(html),
      ipAddress: String(req.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64) || String(req.ip || '').slice(0, 64) || null,
      userAgent: String(req.get('user-agent') || '').slice(0, 400) || null,
    };
  };

  const clientSignatures = async (clientId) => {
    const signatures = await prisma.clientDocumentSignature.findMany({ where: { clientId } });
    return new Map(signatures.map((signature) => [signature.documentId, signature]));
  };

  const findOwnPlan = async (req) => {
    const operation = await prisma.scheduled_operations.findFirst({
      where: { id: String(req.params.id), clientId: req.clientAccount.clientId },
      include: { scheduled_operation_payments: { select: PAYMENT_FIELDS } },
    });
    return operation?.paymentPlan ? operation : null;
  };

  const clientNameOf = async (clientId) => {
    const client = await prisma.financeClient.findUnique({ where: { id: clientId }, select: { name: true, company: true } });
    return client?.company || client?.name || '';
  };

  const presentPlan = (operation, signatures) => {
    const plan = presentClientInstallmentPlan(operation, operation.scheduled_operation_payments || [], signatures);
    if (plan.signature) return plan;
    // Avant la signature, seul le document à signer est communiqué, pas le suivi des règlements.
    return { id: plan.id, reference: plan.reference, purpose: plan.purpose, date: plan.date, totalAmount: plan.totalAmount, signature: null, canSign: true };
  };

  portal.get('/installments', requireClient(), async (req, res) => {
    try {
      const operations = await prisma.scheduled_operations.findMany({
        where: { clientId: req.clientAccount.clientId },
        orderBy: { createdAt: 'desc' },
        include: { scheduled_operation_payments: { select: PAYMENT_FIELDS } },
      });
      const signatures = await clientSignatures(req.clientAccount.clientId);
      res.json({ plans: operations.filter((operation) => operation.paymentPlan).map((operation) => presentPlan(operation, signatures)) });
    } catch (error) {
      fail(res, error, 'Chargement des échéanciers impossible.');
    }
  });

  portal.get('/installments/:id/document', requireClient(), async (req, res) => {
    try {
      const operation = await findOwnPlan(req);
      if (!operation) return res.status(404).json({ error: 'Échéancier introuvable.' });
      const signature = await prisma.clientDocumentSignature.findUnique({ where: { documentId: operation.id } });
      const current = renderInstallmentDocument(operation, await clientNameOf(req.clientAccount.clientId));
      res.set('Cache-Control', 'private, no-store');
      res.json({
        html: signature ? applySignature(signature.documentHtml, signature) : current,
        modifiedSinceSignature: Boolean(signature) && sha256Hex(current) !== signature.documentSha256,
      });
    } catch (error) {
      fail(res, error, 'Chargement de l’échéancier impossible.');
    }
  });

  portal.post('/installments/:id/sign', requireClient(), async (req, res) => {
    try {
      const operation = await findOwnPlan(req);
      if (!operation) return res.status(404).json({ error: 'Échéancier introuvable.' });
      const plan = operation.paymentPlan;
      const html = renderInstallmentDocument(operation, await clientNameOf(req.clientAccount.clientId));
      const data = prepareSignature(req, res, { documentId: operation.id, type: 'INSTALLMENT', number: plan.reference, amount: plan.totalAmount, mention: 'Bon pour accord', html });
      if (!data) return;
      try {
        await prisma.clientDocumentSignature.create({ data });
      } catch (error) {
        if (error?.code === 'P2002') return res.status(409).json({ error: 'Cet échéancier est déjà signé.' });
        throw error;
      }
      auditLog('CLIENT_PORTAL_PLAN_SIGNED', req.clientAccount.identifier, { operationId: operation.id, sha256: data.documentSha256 }, 'success');
      res.status(201).json({ plan: presentPlan(operation, await clientSignatures(req.clientAccount.clientId)) });
    } catch (error) {
      fail(res, error, 'Signature impossible pour le moment.');
    }
  });

  const findOwnDeposit = async (req) => {
    const operation = await findOwnPlan(req);
    const payment = operation?.scheduled_operation_payments.find((candidate) => candidate.id === String(req.params.paymentId));
    return payment ? { operation, payment } : null;
  };

  portal.get('/installments/:id/payments/:paymentId/document', requireClient(), async (req, res) => {
    try {
      const found = await findOwnDeposit(req);
      if (!found) return res.status(404).json({ error: 'Dépôt introuvable.' });
      const signature = await prisma.clientDocumentSignature.findUnique({ where: { documentId: found.payment.id } });
      res.set('Cache-Control', 'private, no-store');
      res.json({
        html: signature ? applySignature(signature.documentHtml, signature) : renderDepositDocument(found.operation, found.payment, await clientNameOf(req.clientAccount.clientId)),
      });
    } catch (error) {
      fail(res, error, 'Chargement du dépôt impossible.');
    }
  });

  portal.post('/installments/:id/payments/:paymentId/validate', requireClient(), async (req, res) => {
    try {
      const found = await findOwnDeposit(req);
      if (!found) return res.status(404).json({ error: 'Dépôt introuvable.' });
      const planSignature = await prisma.clientDocumentSignature.findUnique({ where: { documentId: found.operation.id } });
      if (!planSignature) return res.status(409).json({ error: 'Signez d’abord l’échéancier.' });
      const html = renderDepositDocument(found.operation, found.payment, await clientNameOf(req.clientAccount.clientId));
      const data = prepareSignature(req, res, { documentId: found.payment.id, type: 'DEPOSIT', number: found.operation.paymentPlan.reference, amount: found.payment.amount, mention: 'Dépôt validé', html });
      if (!data) return;
      try {
        await prisma.clientDocumentSignature.create({ data });
      } catch (error) {
        if (error?.code === 'P2002') return res.status(409).json({ error: 'Ce dépôt est déjà validé.' });
        throw error;
      }
      auditLog('CLIENT_PORTAL_DEPOSIT_VALIDATED', req.clientAccount.identifier, { operationId: found.operation.id, paymentId: found.payment.id, amount: found.payment.amount }, 'success');
      res.status(201).json({ plan: presentPlan(found.operation, await clientSignatures(req.clientAccount.clientId)) });
    } catch (error) {
      fail(res, error, 'Validation impossible pour le moment.');
    }
  });

  // ----- Gestion depuis URBEX -----

  const planSummary = (operation, signatures = new Map()) => {
    const plan = presentClientInstallmentPlan(operation, operation.scheduled_operation_payments || [], signatures);
    return {
      id: plan.id, reference: plan.reference, purpose: plan.purpose, totalAmount: plan.totalAmount, paidAmount: plan.paidAmount,
      remainingAmount: plan.remainingAmount, installments: plan.installments.length, signature: plan.signature, payments: plan.payments,
    };
  };

  // Échéanciers partagés avec ce client, et ceux qui ne sont encore partagés avec personne.
  admin.get('/:id/installment-plans', requireAuth, async (req, res) => {
    try {
      const clientId = String(req.params.id);
      const operations = await prisma.scheduled_operations.findMany({
        where: { OR: [{ clientId }, { clientId: null }] },
        orderBy: { createdAt: 'desc' },
        include: { scheduled_operation_payments: { select: { id: true, paidAt: true, period: true, amount: true } } },
      });
      const signatures = new Map((await prisma.clientDocumentSignature.findMany({ where: { clientId } })).map((signature) => [signature.documentId, signature]));
      const plans = operations.filter((operation) => operation.paymentPlan);
      res.json({
        shared: plans.filter((operation) => operation.clientId === clientId).map((operation) => planSummary(operation, signatures)),
        available: plans.filter((operation) => !operation.clientId).map((operation) => planSummary(operation)),
      });
    } catch (error) {
      fail(res, error, 'Chargement des échéanciers impossible.');
    }
  });

  admin.put('/:id/installment-plans/:operationId', requireAuth, async (req, res) => {
    try {
      const client = await prisma.financeClient.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
      if (!client) return res.status(404).json({ error: 'Client introuvable.' });
      const operation = await prisma.scheduled_operations.findUnique({ where: { id: String(req.params.operationId) } });
      if (!operation?.paymentPlan) return res.status(404).json({ error: 'Échéancier introuvable.' });
      if (operation.clientId && operation.clientId !== client.id) return res.status(409).json({ error: 'Cet échéancier est déjà partagé avec un autre client.' });
      await prisma.scheduled_operations.update({ where: { id: operation.id }, data: { clientId: client.id } });
      auditLog('CLIENT_PORTAL_PLAN_SHARED', req.user?.email, { clientId: client.id, operationId: operation.id }, 'success');
      res.json({ ok: true });
    } catch (error) {
      fail(res, error, 'Partage de l’échéancier impossible.');
    }
  });

  admin.delete('/:id/installment-plans/:operationId', requireAuth, async (req, res) => {
    try {
      const operation = await prisma.scheduled_operations.findUnique({ where: { id: String(req.params.operationId) } });
      if (!operation || operation.clientId !== String(req.params.id)) return res.status(404).json({ error: 'Cet échéancier n’est pas partagé avec ce client.' });
      await prisma.scheduled_operations.update({ where: { id: operation.id }, data: { clientId: null } });
      auditLog('CLIENT_PORTAL_PLAN_UNSHARED', req.user?.email, { clientId: operation.clientId, operationId: operation.id }, 'success');
      res.json({ ok: true });
    } catch (error) {
      fail(res, error, 'Retrait du partage impossible.');
    }
  });

  // Preuves de signature d'un client : qui, quand, sur quelle version (le contenu signé reste en base).
  admin.get('/:id/portal-signatures', requireAuth, async (req, res) => {
    try {
      const signatures = await prisma.clientDocumentSignature.findMany({ where: { clientId: String(req.params.id) } });
      res.json({
        signatures: signatures.map((signature) => ({
          ...presentSignature(signature), documentId: signature.documentId, documentNumber: signature.documentNumber,
          ipAddress: signature.ipAddress, userAgent: signature.userAgent,
        })),
      });
    } catch (error) {
      fail(res, error, 'Chargement des signatures impossible.');
    }
  });

  admin.get('/:id/portal-access', requireAuth, async (req, res) => {
    try {
      const account = await prisma.clientPortalAccount.findUnique({ where: { clientId: String(req.params.id) } });
      res.json({ access: presentAccountForAdmin(account) });
    } catch (error) {
      fail(res, error, 'Chargement de l’accès client impossible.');
    }
  });

  // Crée l'accès ou renvoie un nouveau mot de passe provisoire : dans les deux cas le client devra en choisir un autre.
  admin.post('/:id/portal-access', requireAuth, async (req, res) => {
    try {
      const client = await prisma.financeClient.findUnique({ where: { id: String(req.params.id) } });
      if (!client) return res.status(404).json({ error: 'Client introuvable.' });
      const email = String(req.body?.email || client.email || '').trim().toLowerCase();
      if (!isValidEmail(email)) return res.status(400).json({ error: 'Renseignez une adresse e-mail valide pour ce client.' });

      const existing = await prisma.clientPortalAccount.findUnique({ where: { clientId: client.id } });
      const taken = await prisma.clientPortalAccount.findFirst({
        where: { email: { equals: email, mode: 'insensitive' }, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true },
      });
      if (taken) return res.status(409).json({ error: 'Cette adresse e-mail est déjà rattachée à l’espace d’un autre client.' });

      const temporaryPassword = generateTemporaryPassword();
      const credentials = {
        email, passwordHash: hashPasswordForStorage(temporaryPassword), mustChangePassword: true,
        temporaryPasswordExpiresAt: temporaryPasswordExpiry(), isActive: true, updatedAt: new Date(),
      };
      let account;
      if (existing) {
        account = await prisma.clientPortalAccount.update({ where: { id: existing.id }, data: { ...credentials, tokenVersion: { increment: 1 } } });
      } else {
        for (let attempt = 0; !account; attempt++) {
          try {
            account = await prisma.clientPortalAccount.create({
              data: { id: randomUUID(), clientId: client.id, identifier: generateClientIdentifier(), createdBy: req.user?.email || null, ...credentials },
            });
          } catch (error) {
            // Collision d'identifiant : on en tire un autre.
            if (error?.code !== 'P2002' || !String(error.meta?.target || '').includes('identifier') || attempt >= 4) throw error;
          }
        }
      }

      const emailSent = await sendAccessEmail({ email, client, identifier: account.identifier, temporaryPassword, expiresAt: account.temporaryPasswordExpiresAt })
        .catch((error) => { console.error('❌ Espace client : envoi de l’e-mail d’accès —', error.message); return false; });
      auditLog(existing ? 'CLIENT_PORTAL_ACCESS_RESET' : 'CLIENT_PORTAL_ACCESS_CREATED', req.user?.email, { clientId: client.id, emailSent }, 'success');
      res.status(existing ? 200 : 201).json({
        access: presentAccountForAdmin(account),
        emailSent,
        // Sans e-mail, l'administrateur doit pouvoir transmettre lui-même ce mot de passe à usage unique.
        ...(emailSent ? {} : { temporaryPassword }),
      });
    } catch (error) {
      fail(res, error, 'Création de l’accès client impossible.');
    }
  });

  admin.delete('/:id/portal-access', requireAuth, async (req, res) => {
    try {
      const account = await prisma.clientPortalAccount.findUnique({ where: { clientId: String(req.params.id) } });
      if (!account) return res.status(404).json({ error: 'Ce client n’a pas d’accès.' });
      const updated = await prisma.clientPortalAccount.update({
        where: { id: account.id }, data: { isActive: false, tokenVersion: { increment: 1 }, updatedAt: new Date() },
      });
      auditLog('CLIENT_PORTAL_ACCESS_DISABLED', req.user?.email, { clientId: account.clientId }, 'success');
      res.json({ access: presentAccountForAdmin(updated) });
    } catch (error) {
      fail(res, error, 'Désactivation de l’accès client impossible.');
    }
  });

  return { portal, admin };
}
