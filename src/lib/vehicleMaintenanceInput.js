export class MaintenanceInputError extends Error {}

const optionalText = (value) => String(value ?? '').trim() || null;

const numberField = (value, label, fallback, integer = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (!['string', 'number'].includes(typeof value) || (typeof value === 'string' && !value.trim())) {
    throw new MaintenanceInputError(`${label} invalide`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || (integer && (!Number.isSafeInteger(number) || number > 2147483647))) {
    throw new MaintenanceInputError(`${label} invalide`);
  }
  return number;
};

const dateField = (value, label, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') throw new MaintenanceInputError(`${label} invalide`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new MaintenanceInputError(`${label} invalide`);
  const day = value.match(/^\d{4}-\d{2}-\d{2}(?=$|T)/)?.[0];
  if (day && new Date(day).toISOString().slice(0, 10) !== day) {
    throw new MaintenanceInputError(`${label} invalide`);
  }
  return date;
};

export function maintenanceInput(body) {
  const description = String(body.description || '').trim();
  if (!description) throw new MaintenanceInputError('Description requise');
  return {
    type: body.type || 'other',
    description,
    cost: numberField(body.cost, 'Coût', 0),
    mileage: numberField(body.mileage, 'Kilométrage', null, true),
    performedBy: optionalText(body.performedBy),
    location: optionalText(body.location),
    notes: optionalText(body.notes),
    status: body.status || 'completed',
    date: dateField(body.date, "Date d'entretien", new Date()),
    nextDueDate: dateField(body.nextDueDate, 'Prochaine échéance', null),
    updatedAt: new Date()
  };
}

export function serviceScheduleInput(body) {
  return {
    serviceType: body.serviceType || 'other',
    description: optionalText(body.description),
    frequency: body.frequency || 'yearly',
    priority: body.priority || 'medium',
    status: body.status || 'pending',
    notes: optionalText(body.notes),
    plannedDate: dateField(body.plannedDate, 'Date prévue', new Date()),
    updatedAt: new Date()
  };
}
