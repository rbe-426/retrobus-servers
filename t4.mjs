import fs from 'fs';
import { createCanvas } from '@napi-rs/canvas';
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync('C:/Users/belai/Downloads/303.pdf')), useSystemFonts: true }).promise;
for (const n of [3, 4]) {
  const p = await doc.getPage(n); const vp = p.getViewport({ scale: 1 });
  const cv = createCanvas(vp.width, vp.height);
  await p.render({ canvasContext: cv.getContext('2d'), viewport: vp, canvas: cv }).promise;
  fs.writeFileSync(`pg${n}.png`, cv.toBuffer('image/png'));
}
