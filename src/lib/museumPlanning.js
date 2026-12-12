const weekdays = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];

export function validMuseumPlanningCopy(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.recurring !== false ||
      typeof data.personnel !== 'string' || !data.personnel.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)) return false;
  const parsed = new Date(`${data.date}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === data.date;
}

function occursOn(item, date) {
  if (item.excludedDates?.includes(date)) return false;
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!item.date) return item.jour === weekdays[day] && (!item.until || date <= item.until);
  if (!item.recurring) return item.date === date;
  return date >= item.date && (!item.until || date <= item.until) &&
    day === new Date(`${item.date}T12:00:00Z`).getUTCDay();
}

export function museumPlanningReplacements(existing, copies) {
  const targets = new Map();
  for (const copy of copies) {
    if (!targets.has(copy.personnel)) targets.set(copy.personnel, new Set());
    targets.get(copy.personnel).add(copy.date);
  }
  return existing.flatMap(record => {
    const dates = [...(targets.get(record.data.personnel) || [])].filter(date => occursOn(record.data, date));
    if (!dates.length) return [];
    if (record.data.date && !record.data.recurring) return [{ id: record.id, remove: true }];
    return [{
      id: record.id,
      data: { ...record.data, excludedDates: [...new Set([...(record.data.excludedDates || []), ...dates])].sort() }
    }];
  });
}
