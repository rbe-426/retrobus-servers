export class FuelInputError extends Error {}

export function vehicleFuelInput(body = {}) {
  const number = (value, label, max) => {
    if (!['string', 'number'].includes(typeof value) || String(value).trim() === '') {
      throw new FuelInputError(`${label} requis`);
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
      throw new FuelInputError(`${label} invalide`);
    }
    return parsed;
  };
  const fuel = number(body.fuel, 'Niveau de gasoil', 100);
  const mileage = number(body.mileage, 'Kilométrage', Number.MAX_SAFE_INTEGER);
  const day = body.fuelRecordedAt;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new FuelInputError('Date du relevé requise (AAAA-MM-JJ)');
  }
  const date = new Date(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new FuelInputError('Date du relevé invalide');
  }
  return { fuel, mileage, fuelMileage: mileage, fuelRecordedAt: date, updatedAt: new Date() };
}
