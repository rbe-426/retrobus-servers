import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { MuseumTicketingError, museumRecord, museumDate, museumCodeInput, quoteMuseumReservation, museumReservationInput } from '../lib/museumTicketing.js';

export function createMuseumTicketingRouter({ prisma, requireAuth }) {
  const router = Router();
  router.use(requireAuth);
  const run = (handler) => async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      console.error('Museum ticketing:', error.message);
      res.status(error instanceof MuseumTicketingError ? error.status : error.code === 'P2034' ? 409 : 500)
        .json({ error: error instanceof MuseumTicketingError ? error.message : error.code === 'P2034' ? 'Une autre opération a eu lieu. Actualisez puis réessayez.' : 'Opération de billetterie impossible.' });
    }
  };
  const transaction = (handler) => prisma.$transaction(handler, { isolationLevel: 'Serializable', maxWait: 15000, timeout: 30000 });
  const catalog = async (db) => {
    const rows = await db.museumWorkspaceRecord.findMany({ where: { section: { in: ['tickets', 'reductions', 'exonerations', 'museum-codes'] } } });
    const list = (section) => rows.filter(row => row.section === section).map(museumRecord);
    return { tickets: list('tickets'), reductions: list('reductions'), exonerations: list('exonerations'), codes: list('museum-codes') };
  };
  const reservation = async (db, id) => {
    const row = await db.museumWorkspaceRecord.findFirst({ where: { id, section: 'reservations' } });
    if (!row) throw new MuseumTicketingError('Réservation introuvable.', 404);
    return row;
  };
  const update = (db, row, data) => db.museumWorkspaceRecord.update({ where: { id: row.id }, data: { data } });
  const consumeCode = async (db, quote) => {
    if (!quote.promo) return;
    const row = await db.museumWorkspaceRecord.findFirst({ where: { id: quote.promo.id, section: 'museum-codes' } });
    await update(db, row, { ...row.data, usedCount: Number(row.data.usedCount || 0) + 1 });
  };

  router.post('/quote', run(async (req, res) => {
    const items = await catalog(prisma);
    if (req.body.reservationId) {
      const existing = await reservation(prisma, req.body.reservationId);
      if (existing.data.paiementEffectue || existing.data.arrivedAt) throw new MuseumTicketingError('Une réservation réglée ne peut plus être modifiée.', 409);
      const previousCode = items.codes.find(code => code.id === existing.data.pricing?.promo?.id);
      if (previousCode) previousCode.usedCount = Math.max(0, Number(previousCode.usedCount || 0) - 1);
    }
    res.json(quoteMuseumReservation(req.body, items, req.user?.email));
  }));

  router.post('/reservations', run(async (req, res) => {
    const id = String(req.body.requestId || '');
    if (!/^[a-f\d-]{36}$/i.test(id)) throw new MuseumTicketingError('Identifiant de requête invalide.');
    const row = await transaction(async db => {
      const existing = await db.museumWorkspaceRecord.findUnique({ where: { id } });
      if (existing) {
        if (existing.section !== 'reservations') throw new MuseumTicketingError('Identifiant déjà utilisé.', 409);
        return existing;
      }
      const quote = quoteMuseumReservation(req.body, await catalog(db), req.user?.email);
      const data = museumReservationInput(req.body, quote);
      const saved = await db.museumWorkspaceRecord.create({ data: { id, section: 'reservations', data } });
      await consumeCode(db, quote);
      return saved;
    });
    res.status(201).json({ record: museumRecord(row) });
  }));

  router.patch('/reservations/:id', run(async (req, res) => {
    const row = await transaction(async db => {
      const existing = await reservation(db, req.params.id);
      if (existing.data.paiementEffectue || existing.data.arrivedAt) throw new MuseumTicketingError('Une réservation réglée ne peut plus être modifiée.', 409);
      const previousCodeId = existing.data.pricing?.promo?.id;
      if (previousCodeId) {
        const previousCode = await db.museumWorkspaceRecord.findFirst({ where: { id: previousCodeId, section: 'museum-codes' } });
        if (previousCode) await update(db, previousCode, { ...previousCode.data, usedCount: Math.max(0, Number(previousCode.data.usedCount || 0) - 1) });
      }
      const quote = quoteMuseumReservation(req.body, await catalog(db), req.user?.email);
      const data = museumReservationInput(req.body, quote);
      await consumeCode(db, quote);
      return update(db, existing, { ...existing.data, ...data, createdAt: existing.data.createdAt || data.createdAt });
    });
    res.json({ record: museumRecord(row) });
  }));

  router.post('/reservations/:id/payment', run(async (req, res) => {
    const row = await transaction(async db => {
      const existing = await reservation(db, req.params.id);
      if (existing.data.paiementEffectue) return existing;
      if (req.body.confirmed !== true || req.body.identityVerified !== true || req.body.documentsVerified !== true) throw new MuseumTicketingError('Vérifiez l’identité, les justificatifs et confirmez le règlement.');
      if (!['CB', 'Espèces', 'Chèque', 'Virement', 'Gratuit'].includes(req.body.method)) throw new MuseumTicketingError('Mode de paiement invalide.');
      const amount = Number(existing.data.montantTotal);
      if (existing.data.montantTotal == null || !Number.isFinite(amount) || amount < 0) throw new MuseumTicketingError('Montant de réservation invalide.');
      if (amount > 0 && req.body.method === 'Gratuit') throw new MuseumTicketingError('Cette réservation n’est pas gratuite.');
      return update(db, existing, {
        ...existing.data, paiementEffectue: true,
        payment: { amount, method: req.body.method, at: new Date().toISOString(), by: req.user?.email || req.user?.id, identityVerified: true, documentsVerified: true }
      });
    });
    res.json({ record: museumRecord(row) });
  }));

  router.post('/reservations/:id/arrival', run(async (req, res) => {
    const result = await transaction(async db => {
      const row = await reservation(db, req.params.id);
      if (!row.data.paiementEffectue) throw new MuseumTicketingError('Le paiement doit être confirmé avant l’entrée.', 409);
      if (row.data.arrivedAt) return { record: museumRecord(row) };
      if (req.body.identityVerified !== true || req.body.documentsVerified !== true) throw new MuseumTicketingError('Les vérifications d’accueil sont requises.');
      const now = new Date();
      const visitor = await db.museumWorkspaceRecord.create({ data: {
        id: randomUUID(), section: 'visitors', data: {
          nom: row.data.nom, nbPersonnes: row.data.nbPersonnes, motif: row.data.motif,
          date: museumDate(now), heureArrivee: now.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }),
          montantPaye: row.data.montantTotal, paiementEffectue: true, reservationId: row.id,
          isFromReservation: true, arrivedAt: now.toISOString()
        }
      } });
      const saved = await update(db, row, { ...row.data, arrivedAt: now.toISOString(), visitorId: visitor.id });
      return { record: museumRecord(saved), visitor: museumRecord(visitor) };
    });
    res.json(result);
  }));

  router.get('/codes', run(async (_req, res) => {
    const records = await prisma.museumWorkspaceRecord.findMany({ where: { section: 'museum-codes' }, orderBy: { updatedAt: 'desc' } });
    res.json({ records: records.map(museumRecord) });
  }));
  router.post('/codes', run(async (req, res) => {
    const data = museumCodeInput(req.body);
    const row = await transaction(async db => {
      const records = await db.museumWorkspaceRecord.findMany({ where: { section: 'museum-codes' } });
      if (records.some(record => record.data.code === data.code)) throw new MuseumTicketingError('Ce code existe déjà.', 409);
      return db.museumWorkspaceRecord.create({ data: { section: 'museum-codes', data: { ...data, usedCount: 0 } } });
    });
    res.status(201).json({ record: museumRecord(row) });
  }));
  router.patch('/codes/:id', run(async (req, res) => {
    if (typeof req.body.actif !== 'boolean') throw new MuseumTicketingError('Statut du code invalide.');
    const row = await transaction(async db => {
      const existing = await db.museumWorkspaceRecord.findFirst({ where: { id: req.params.id, section: 'museum-codes' } });
      if (!existing) throw new MuseumTicketingError('Code introuvable.', 404);
      return update(db, existing, { ...existing.data, actif: req.body.actif });
    });
    res.json({ record: museumRecord(row) });
  }));
  return router;
}
