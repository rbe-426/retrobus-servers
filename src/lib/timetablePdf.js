// Lecture d'une fiche horaire PDF (grille : une ligne par arrêt, une colonne par course) et calcul des décalages par arrêt.
const TIME = /^(\d{1,2}):(\d{2})$/;
const PERIOD = /^(du lundi|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|tous les jours|jours? (scolaires|fériés)|vacances)/i;

export const normalizeName = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim();

const toMinutes = (text) => { const m = TIME.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const formatTime = (minutes) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// Chaque page : éléments de texte -> lignes (même ordonnée) -> blocs (une période = un bloc) -> tableaux arrêt x course.
export async function readTimetablePdf(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
  const blocks = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const content = await (await doc.getPage(number)).getTextContent();
    const items = content.items.filter((item) => item.str && item.str.trim())
      .map((item) => ({ text: item.str.trim(), x: item.transform[4], y: item.transform[5] }));
    const times = items.filter((item) => TIME.test(item.text));
    if (!times.length) continue;
    const gridLeft = Math.min(...times.map((item) => item.x));
    const rows = [];
    for (const item of items.sort((a, b) => b.y - a.y || a.x - b.x)) {
      const row = rows.find((r) => Math.abs(r.y - item.y) <= 2.5);
      if (row) row.items.push(item); else rows.push({ y: item.y, items: [item] });
    }
    let block = null;
    for (const row of rows) {
      const heading = row.items.find((item) => PERIOD.test(item.text) && item.x >= gridLeft * 0.5);
      if (heading) { block = { period: heading.text, rows: [] }; blocks.push(block); continue; }
      if (!block) continue;
      const rowTimes = row.items.filter((item) => TIME.test(item.text));
      const name = row.items.filter((item) => !TIME.test(item.text) && item.x >= gridLeft * 0.45 && item.x < gridLeft - 2)
        .sort((a, b) => a.x - b.x).map((item) => item.text).join(' ').replace(/\s+-\s+/g, ' - ').trim();
      if (!name) continue;
      block.rows.push({ name, times: rowTimes.map((item) => ({ x: item.x, minutes: toMinutes(item.text) })) });
    }
  }
  return blocks.filter((block) => block.rows.length > 1 && block.rows.some((row) => row.times.length));
}

// Colonnes d'un bloc : abscisses regroupées (tolérance 6 pt), triées de gauche à droite.
function tripsOf(block) {
  const xs = [];
  for (const row of block.rows) for (const t of row.times) if (!xs.some((x) => Math.abs(x - t.x) <= 6)) xs.push(t.x);
  xs.sort((a, b) => a - b);
  return xs.map((x) => block.rows.map((row) => {
    const hit = row.times.find((t) => Math.abs(t.x - x) <= 6);
    return hit ? hit.minutes : null;
  }));
}

const sameStop = (a, b) => { const x = normalizeName(a); const y = normalizeName(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

// stops : arrêts de l'itinéraire [{city, label}] ; renvoie les décalages en minutes depuis le premier arrêt reconnu.
export function matchTimetable(blocks, stops) {
  let best = null;
  for (const block of blocks) {
    const mapping = stops.map((stop) => block.rows.findIndex((row) => sameStop(row.name, stop.label)));
    const found = mapping.filter((i) => i >= 0);
    // Un sens est reconnu quand l'ordre des arrêts de la fiche suit celui de l'itinéraire.
    const score = found.length >= 2 && found.every((value, index) => index === 0 || value > found[index - 1]) ? found.length : 0;
    if (score >= 2 && (!best || score > best.score)) best = { score, mapping };
  }
  if (!best) return { error: 'Aucun tableau de la fiche ne correspond aux arrêts de cet itinéraire.' };
  const group = blocks.filter((block) => stops.map((stop) => block.rows.findIndex((row) => sameStop(row.name, stop.label))).join() === best.mapping.join());
  const anchorStop = best.mapping.findIndex((i) => i >= 0);
  const deltas = stops.map(() => []);
  const departures = {};
  for (const block of group) {
    for (const trip of tripsOf(block)) {
      const base = trip[best.mapping[anchorStop]];
      if (base == null) continue;
      (departures[block.period] = departures[block.period] || []).push(formatTime(base));
      let previous = base;
      stops.forEach((_, index) => {
        const slot = best.mapping[index];
        if (slot < 0 || trip[slot] == null) return;
        let value = trip[slot];
        if (value < previous - 600) value += 1440;
        previous = value;
        deltas[index].push(value - base);
      });
    }
  }
  const offsets = deltas.map((list, index) => {
    if (index === anchorStop) return 0;
    if (!list.length) return null;
    list.sort((a, b) => a - b);
    return Math.max(0, list[Math.floor(list.length / 2)]);
  });
  return { offsets, departures, matched: best.score, total: stops.length, anchorStop };
}
