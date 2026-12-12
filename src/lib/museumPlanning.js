import { isDeepStrictEqual } from 'node:util';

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

export async function swapMuseumPlanning(prisma, input, operator) {
  const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
  const { requestId, source, target, agreed, expected } = input || {};
  if (typeof requestId !== 'string' || !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId)) fail('Identifiant d’échange invalide.');
  if (![source, target].every(cell => cell && validMuseumPlanningCopy({ ...cell, recurring: false }))) fail('Choisissez deux personnes et dates valides.');
  if (source.personnel === target.personnel && source.date === target.date) fail('Choisissez deux cellules différentes.');
  if (source.personnel !== target.personnel && agreed !== true) fail('Confirmez l’accord des deux personnes avant l’échange.');
  if (!Array.isArray(expected?.source) || !Array.isArray(expected?.target)) fail('Actualisez les cellules avant l’échange.');
  const cells = [source, target].map(cell => ({ personnel: cell.personnel, date: cell.date }));
  const signature = { cells, agreed: agreed === true, expected };
  return prisma.$transaction(async db => {
    const receiptId = `planning-swap:${requestId}`;
    const receipt = await db.museumWorkspaceRecord.findUnique({ where: { id: receiptId } });
    if (receipt && (receipt.section !== 'planning-swaps' || !isDeepStrictEqual(receipt.data.signature, signature))) fail('Identifiant déjà utilisé pour un autre échange.', 409);
    if (!receipt) {
      const rows = await db.museumWorkspaceRecord.findMany({ where: { section: 'planning' } });
      const blocks = cells.map(cell => rows.filter(row => row.data.personnel === cell.personnel && occursOn(row.data, cell.date)));
      const sorted = list => [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      for (const [index, key] of ['source', 'target'].entries()) {
        const current = blocks[index].map(row => ({ ...row.data, id: row.id }));
        if (!isDeepStrictEqual(sorted(current), sorted(expected[key]))) fail('Le planning a changé. Actualisez l’aperçu et confirmez à nouveau l’échange.', 409);
      }
      if (!blocks[0].length && !blocks[1].length) fail('Les deux cellules sont vides.');
      const copies = blocks.flatMap((list, index) => list.map(row => {
        const { id: _id, excludedDates: _excludedDates, legacyRecurring: _legacyRecurring, ...data } = row.data;
        const destination = cells[1 - index];
        return {
          ...data, ...destination, recurring: false, until: '',
          jour: weekdays[new Date(`${destination.date}T12:00:00Z`).getUTCDay()]
        };
      }));
      for (const change of museumPlanningReplacements(rows, cells)) {
        if (change.remove) await db.museumWorkspaceRecord.delete({ where: { id: change.id } });
        else await db.museumWorkspaceRecord.update({ where: { id: change.id }, data: { data: change.data } });
      }
      for (const [index, data] of copies.entries()) {
        await db.museumWorkspaceRecord.create({ data: { id: `${receiptId}:${index}`, section: 'planning', data } });
      }
      await db.museumWorkspaceRecord.create({ data: {
        id: receiptId, section: 'planning-swaps',
        data: { signature, at: new Date().toISOString(), by: operator || null }
      } });
    }
    const planning = await db.museumWorkspaceRecord.findMany({ where: { section: 'planning' }, orderBy: { updatedAt: 'desc' } });
    return { planning: planning.map(row => ({ ...row.data, id: row.id })) };
  }, { isolationLevel: 'Serializable', maxWait: 15000, timeout: 30000 });
}
