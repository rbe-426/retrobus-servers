export class InstallmentPlanError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function installmentCents(value) {
  const text = String(value ?? '').trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new InstallmentPlanError('Montant invalide : deux décimales au maximum.');
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new InstallmentPlanError('Chaque montant doit être strictement positif.');
  return cents;
}

export function installmentDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    throw new InstallmentPlanError('Date invalide (format attendu : AAAA-MM-JJ).');
  }
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new InstallmentPlanError('Date de règlement invalide.');
  }
  return date;
}

export function monthlyInstallments(amount, countValue, firstDate) {
  const total = installmentCents(amount);
  const count = Number(countValue);
  const start = installmentDate(firstDate);
  if (!Number.isSafeInteger(count) || count < 1 || count > total) {
    throw new InstallmentPlanError('Choisissez un nombre entier d’échéances, avec au moins un centime par échéance.');
  }
  if (start.getUTCFullYear() * 12 + start.getUTCMonth() + count - 1 >= 120000) {
    throw new InstallmentPlanError('La dernière échéance dépasse l’année 9999.');
  }
  const base = Math.floor(total / count);
  return Array.from({ length: count }, (_, index) => {
    const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index + 1, 0)).getUTCDate();
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index, Math.min(start.getUTCDate(), lastDay)));
    return { date: date.toISOString().slice(0, 10), amount: ((base + (index < total % count ? 1 : 0)) / 100).toFixed(2) };
  });
}

export function normalizeInstallmentPlan(input) {
  if (!input || input.version !== 1) throw new InstallmentPlanError('Format d’échéancier non pris en charge.');
  const result = { version: 1 };
  for (const key of ['reference', 'date', 'debtor', 'debtorDetails', 'creditor', 'creditorDetails', 'purpose', 'payment', 'conditions']) {
    if (typeof input[key] !== 'string' || input[key].length > (key === 'conditions' ? 20000 : 2000)) {
      throw new InstallmentPlanError(`Champ invalide : ${key}.`);
    }
    result[key] = input[key].trim();
  }
  for (const key of ['reference', 'debtor', 'creditor', 'purpose', 'payment']) {
    if (!result[key]) throw new InstallmentPlanError('Renseignez la référence, les parties, l’objet et les modalités de paiement.');
  }
  installmentDate(result.date);
  const total = installmentCents(input.totalAmount);
  result.totalAmount = (total / 100).toFixed(2);
  if (!Array.isArray(input.installments) || !input.installments.length) throw new InstallmentPlanError('Ajoutez au moins une échéance.');
  let sum = 0;
  let previousDate = '';
  result.installments = input.installments.map(row => {
    installmentDate(row?.date);
    if (row.date <= previousDate) throw new InstallmentPlanError('Les dates doivent être dans un ordre strictement croissant.');
    previousDate = row.date;
    const cents = installmentCents(row.amount);
    sum += cents;
    if (!Number.isSafeInteger(sum)) throw new InstallmentPlanError('Le total dépasse la précision de calcul disponible.');
    return { date: row.date, amount: (cents / 100).toFixed(2) };
  });
  if (sum !== total) throw new InstallmentPlanError('Le total des échéances doit correspondre exactement à la somme due.');
  return result;
}

export function installmentOperationData(input, existing = null, hasPayments = false) {
  const plan = normalizeInstallmentPlan(input);
  if (hasPayments && (!existing?.paymentPlan
    || plan.totalAmount !== existing.paymentPlan.totalAmount
    || JSON.stringify(plan.installments) !== JSON.stringify(existing.paymentPlan.installments))) {
    throw new InstallmentPlanError('Des paiements sont déjà enregistrés : les dates et montants ne peuvent plus être modifiés.', 409);
  }

  return {
    paymentPlan: plan,
    type: 'SCHEDULED_PAYMENT',
    description: plan.purpose,
    amount: Number(plan.installments[0].amount),
    totalAmount: Number(plan.totalAmount),
    remainingTotalAmount: hasPayments ? existing.remainingTotalAmount : Number(plan.totalAmount),
    frequency: 'MONTHLY',
    recurring: 'MONTHLY',
    nextDate: new Date(`${plan.installments[0].date}T12:00:00Z`),
    estimatedEndDate: new Date(`${plan.installments.at(-1).date}T12:00:00Z`),
  };
}

export async function recordInstallmentPayment(prisma, operationId, { id, amount, period, deleteId }) {
  return prisma.$transaction(async tx => {
    const operation = await tx.scheduled_operations.findUnique({ where: { id: operationId } });
    if (!operation?.paymentPlan) throw new InstallmentPlanError('Échéancier introuvable.', 404);
    const payments = await tx.scheduled_operation_payments.findMany({ where: { scheduledOperationId: operationId } });
    const paid = payments.reduce((sum, payment) => sum + installmentCents(payment.amount), 0);
    const total = installmentCents(operation.totalAmount);
    let payment;
    let nextPaid;
    if (deleteId) {
      payment = payments.find(row => row.id === deleteId);
      if (!payment) throw new InstallmentPlanError('Paiement introuvable pour cet échéancier.', 404);
      await tx.scheduled_operation_payments.delete({ where: { id: deleteId } });
      nextPaid = paid - installmentCents(payment.amount);
    } else {
      const cents = installmentCents(amount);
      installmentDate(period);
      if (paid + cents > total) throw new InstallmentPlanError('Le paiement dépasse le solde restant.');
      payment = await tx.scheduled_operation_payments.create({
        data: { id, scheduledOperationId: operationId, amount: cents / 100, period, paidAt: new Date() },
      });
      nextPaid = paid + cents;
    }
    const updated = await tx.scheduled_operations.update({
      where: { id: operationId },
      data: { remainingTotalAmount: (total - nextPaid) / 100, paymentsCount: payments.length + (deleteId ? -1 : 1) },
    });
    return { payment, operation: updated };
  }, { isolationLevel: 'Serializable' });
}
