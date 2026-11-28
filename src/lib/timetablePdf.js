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
  let ocr = null;
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    const content = await page.getTextContent();
    let items = content.items.filter((item) => item.str && item.str.trim())
      .map((item) => ({ text: item.str.trim(), x: item.transform[4], y: item.transform[5] }));
    // Texte vectorisé (aucune couche texte) : reconnaissance optique de la page rendue.
    if (!items.some((item) => TIME.test(item.text))) {
      ocr = ocr || await createOcr();
      items = await ocrPage(page, ocr);
    }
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
      if (!name || !rowTimes.length) continue;
      block.rows.push({ name, times: rowTimes.map((item) => ({ x: item.x, minutes: toMinutes(item.text) })) });
    }
  }
  if (ocr) await ocr.terminate().catch(() => {});
  return blocks.filter((block) => block.rows.length > 1 && block.rows.some((row) => row.times.length));
}

async function createOcr() {
  const { createWorker } = await import('tesseract.js');
  return createWorker('fra', 1, { cachePath: process.env.TESSDATA_CACHE || undefined });
}

const OCR_SCALE = 3;

// Les bandeaux de période sont en blanc sur fond noir, ignorés par la lecture de page : on les détecte puis on les lit un par un.
async function ocrPage(page, worker) {
  const { createCanvas } = await import('@napi-rs/canvas');
  const viewport = page.getViewport({ scale: OCR_SCALE });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  const normal = await worker.recognize(canvas.toBuffer('image/png'), {}, { blocks: true });
  const items = ocrItems(normal.data, viewport.height, false);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const from = Math.floor(width * 0.3);
  const dark = (x, y) => { const i = (y * width + x) * 4; return pixels[i] < 70 && pixels[i + 1] < 70 && pixels[i + 2] < 70; };
  const bars = [];
  let start = null;
  for (let y = 0; y <= height; y += 1) {
    let count = 0;
    if (y < height) for (let x = from; x < width; x += 2) if (dark(x, y)) count += 1;
    const isBar = count > (width - from) / 2 * 0.5;
    if (isBar && start === null) start = y;
    if (!isBar && start !== null) { if (y - start >= 20 && y - start <= 120) bars.push({ y0: start, y1: y }); start = null; }
  }
  for (const bar of bars) {
    const colDark = (x) => { let n = 0; let t = 0; for (let y = bar.y0 + 2; y < bar.y1 - 2; y += 2) { t += 1; if (dark(x, y)) n += 1; } return t > 0 && n / t >= 0.5; };
    let x0 = from; while (x0 < width && !colDark(x0)) x0 += 1;
    let x1 = width - 1; while (x1 > x0 && !colDark(x1)) x1 -= 1;
    if (x1 - x0 < 100) continue;
    const scale = 2;
    const crop = createCanvas((x1 - x0 + 40) * scale, (bar.y1 - bar.y0 + 40) * scale);
    const cctx = crop.getContext('2d');
    cctx.fillStyle = '#000';
    cctx.fillRect(0, 0, crop.width, crop.height);
    cctx.drawImage(canvas, x0, bar.y0, x1 - x0, bar.y1 - bar.y0, 20 * scale, 20 * scale, (x1 - x0) * scale, (bar.y1 - bar.y0) * scale);
    const cp = cctx.getImageData(0, 0, crop.width, crop.height);
    for (let i = 0; i < cp.data.length; i += 4) { cp.data[i] = 255 - cp.data[i]; cp.data[i + 1] = 255 - cp.data[i + 1]; cp.data[i + 2] = 255 - cp.data[i + 2]; }
    cctx.putImageData(cp, 0, 0);
    await worker.setParameters({ tessedit_pageseg_mode: '7' });
    let { data } = await worker.recognize(crop.toBuffer('image/png'));
    let text = String(data.text || '').replace(/\s+/g, ' ').trim();
    if (!PERIOD.test(text)) {
      ({ data } = await worker.recognize(crop.toBuffer('image/png'), { rectangle: { left: 0, top: 0, width: Math.min(crop.width, 700), height: crop.height - 12 } }));
      text = String(data.text || '').replace(/\s+/g, ' ').trim();
    }
    await worker.setParameters({ tessedit_pageseg_mode: '3' });
    if (PERIOD.test(text)) items.push({ text, x: x0 / OCR_SCALE, y: (height - (bar.y0 + bar.y1) / 2) / OCR_SCALE });
  }
  return items;
}

function ocrItems(data, height, onlyPeriods) {
  const items = [];
  const toY = (w) => (height - (w.bbox.y0 + w.bbox.y1) / 2) / OCR_SCALE;
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    let phrase = null;
    for (const w of (l.words || []).filter((word) => word.text && word.text.trim())) {
      const text = w.text.trim();
      const time = /^\d{1,2}[:h.]?\d{2}$/.test(text);
      if (time && !onlyPeriods) {
        phrase = null;
        items.push({ text: text.replace(/^(\d{1,2})[:h.]?(\d{2})$/, '$1:$2'), x: w.bbox.x0 / OCR_SCALE, y: toY(w), loose: !/[:h.]/.test(text) });
      } else if (phrase && w.bbox.x0 - phrase.end < 25) {
        phrase.item.text += ` ${text}`;
        phrase.end = w.bbox.x1;
      } else {
        const item = { text, x: w.bbox.x0 / OCR_SCALE, y: toY(w) };
        items.push(item);
        phrase = { item, end: w.bbox.x1 };
      }
    }
  }
  // Une heure sans « : » (ex. 1212) n'est retenue que sur une ligne de grille déjà lue (évite d'y prendre un millésime).
  const strictPerRow = (y) => items.filter((i) => !i.loose && Math.abs(i.y - y) <= 2.5).length;
  return (onlyPeriods ? items.filter((item) => PERIOD.test(item.text)) : items)
    .filter((item) => !item.loose || strictPerRow(item.y) >= 5)
    .filter((item) => !PERIOD.test(item.text));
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
