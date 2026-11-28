require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const root = 'C:/Dev/RETROBUS_ESSONNE/Interne/ineo-rbe-exe/artifacts/';
const items = [
  { product: 'UC', version: '26.11.048', file: root + 'InéoRétroBus-Setup.exe', prefix: 'Ineo-Retrobus-Setup', notes: 'Annonces : « prochain arrêt » au délai de pré-annonce des Normes, prononciation personnalisée des arrêts, heures de passage transmises à la console.' },
  { product: 'PLANNING', version: '26.11.065', file: root + 'InéoRétroBus-Planification-Setup.exe', prefix: 'Ineo-Planning-Setup', notes: 'Colonne « Prononciation (voix) » dans l’éditeur d’itinéraire : texte lu sans changer le nom affiché.' },
];
(async () => {
  for (const it of items) {
    const buffer = fs.readFileSync(it.file);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const data = { fileName: `${it.prefix}-${it.version}.exe`, size: buffer.length, sha256, notes: it.notes, data: buffer, createdBy: 'copilot' };
    await prisma.ineoDesktopRelease.upsert({ where: { product_version: { product: it.product, version: it.version } }, create: { product: it.product, version: it.version, ...data }, update: data });
    await prisma.changelog.create({ data: { title: `Inéo ${it.product} ${it.version}`, version: it.version, changes: [it.notes] } });
    console.log(it.product, sha256.slice(0, 8));
  }
  await prisma.$disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
