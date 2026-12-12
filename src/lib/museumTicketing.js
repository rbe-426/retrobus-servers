export class MuseumTicketingError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const museumRecord = (record) => ({ ...record.data, id: record.id });
export const museumDate = (date = new Date()) => date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });

const fail = (message) => { throw new MuseumTicketingError(message); };
const text = (value) => typeof value === 'string' ? value.trim() : '';
const cents = (value) => {
  if (value === '' || value == null || !Number.isFinite(Number(value)) || Number(value) < 0) fail('Montant invalide.');
  return Math.round(Number(value) * 100);
};
const validDate = (value) => {
  const date = new Date(`${value}T12:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

export function museumCodeInput(input) {
  const code = text(input.code).toUpperCase();
  if (!/^[A-Z0-9_-]{2,40}$/.test(code) || !text(input.nom)) fail('Code et libellé requis.');
  if (!['percentage', 'fixed'].includes(input.type)) fail('Type de réduction invalide.');
  const value = Number(input.value);
  if (!Number.isFinite(value) || value <= 0 || (input.type === 'percentage' && value > 100)) fail('Valeur de réduction invalide.');
  const validFrom = text(input.validFrom);
  const validUntil = text(input.validUntil);
  if ((validFrom && !validDate(validFrom)) || (validUntil && !validDate(validUntil)) || (validFrom && validUntil && validUntil < validFrom)) fail('Période de validité invalide.');
  const maxUses = input.maxUses === '' || input.maxUses == null ? null : Number(input.maxUses);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) fail('Le nombre maximal d’utilisations doit être positif.');
  const allowedEmails = text(input.allowedEmails).toLowerCase().split(/[,;\s]+/).filter(Boolean);
  if (input.internal && (!allowedEmails.length || allowedEmails.some(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) fail('Indiquez les e-mails autorisés pour le code interne.');
  return { code, nom: text(input.nom), type: input.type, value, validFrom, validUntil, maxUses, internal: Boolean(input.internal), allowedEmails, actif: input.actif !== false };
}

export function quoteMuseumReservation(input, catalog, email, today = museumDate()) {
  if (!Array.isArray(input.visitors) || !input.visitors.length || input.visitors.length > 200) fail('Ajoutez entre 1 et 200 visiteurs.');
  const visitors = input.visitors.map((visitor, index) => {
    const tariff = catalog.tickets.find(item => item.id === visitor.ticketId && item.actif);
    if (!tariff) fail(`Visiteur ${index + 1} : tarif indisponible.`);
    if (visitor.reductionId && visitor.exonerationId) fail('Une réduction et une exonération ne peuvent pas être cumulées.');
    const reduction = visitor.reductionId ? catalog.reductions.find(item => item.id === visitor.reductionId && item.actif) : null;
    const exoneration = visitor.exonerationId ? catalog.exonerations.find(item => item.id === visitor.exonerationId && item.actif) : null;
    if (visitor.reductionId && !reduction) fail('Réduction indisponible.');
    if (visitor.exonerationId && !exoneration) fail('Exonération indisponible.');
    const percentage = exoneration ? 100 : reduction ? Number(reduction.pourcentage) : 0;
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) fail('Pourcentage de réduction invalide.');
    const base = cents(tariff.prix);
    return {
      name: text(visitor.name) || `Visiteur ${index + 1}`, ticketId: tariff.id, ticketName: tariff.nom,
      reductionId: reduction?.id || '', exonerationId: exoneration?.id || '',
      benefit: reduction?.nom || exoneration?.nom || '',
      justification: reduction?.justificatif || exoneration?.justificatif || '',
      notes: text(visitor.notes), baseCents: base, amountCents: Math.round(base * (100 - percentage) / 100)
    };
  });
  const subtotal = visitors.reduce((sum, visitor) => sum + visitor.amountCents, 0);
  let promo = null;
  const requested = text(input.promoCode).toUpperCase();
  if (requested) {
    const code = catalog.codes.find(item => item.code === requested && item.actif);
    if (!code) fail('Code promotionnel inconnu ou désactivé.');
    if ((code.validFrom && today < code.validFrom) || (code.validUntil && today > code.validUntil)) fail('Code hors période de validité.');
    if (code.maxUses && Number(code.usedCount || 0) >= code.maxUses) fail('Code épuisé.');
    if (code.internal && !code.allowedEmails?.includes(String(email || '').toLowerCase())) fail('Ce code interne n’est pas autorisé pour votre compte.');
    if (!['percentage', 'fixed'].includes(code.type) || !Number.isFinite(Number(code.value)) || code.value <= 0 || (code.type === 'percentage' && code.value > 100)) fail('Configuration du code invalide.');
    const discountCents = Math.min(subtotal, code.type === 'percentage' ? Math.round(subtotal * Number(code.value) / 100) : cents(code.value));
    promo = { id: code.id, code: code.code, nom: code.nom, discountCents };
  }
  return { visitors, subtotalCents: subtotal, promo, totalCents: subtotal - (promo?.discountCents || 0) };
}

export function museumReservationInput(input, quote) {
  const date = text(input.dateReservation);
  const time = text(input.creneauSouhaite);
  if (!text(input.nom) || !validDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('Nom, date et heure de visite valides requis.');
  if (!['reservation', 'walkin'].includes(input.channel)) fail('Canal de réservation invalide.');
  const email = text(input.email);
  if ((input.channel === 'reservation' && !email) || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) fail('Adresse e-mail valide requise.');
  return {
    nom: text(input.nom), email, telephone: text(input.telephone), dateReservation: date,
    creneauSouhaite: time, motif: text(input.motif) || 'Visite libre', channel: input.channel,
    commentaire: text(input.commentaire), nbPersonnes: quote.visitors.length,
    visitors: quote.visitors, pricing: quote, montantTotal: quote.totalCents / 100,
    paiementEffectue: false, statut: 'Confirmée', createdAt: new Date().toISOString()
  };
}
