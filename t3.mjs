import fs from 'fs';
import { readTimetablePdf } from './src/lib/timetablePdf.js';
const b = await readTimetablePdf(fs.readFileSync('C:/Users/belai/Downloads/303.pdf'));
console.log(b.length);
