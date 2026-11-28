import fs from 'fs';
import { readTimetablePdf } from './src/lib/timetablePdf.js';
const b = await readTimetablePdf(fs.readFileSync('C:/Users/belai/Downloads/303.pdf'));
for (const x of b) console.log(x.period, x.rows.length, x.rows[0].name, x.rows[0].times.length, x.rows.at(-1).name, x.rows.at(-1).times.length);
