require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const dist = (a, b) => Math.hypot((a[0] - b[0]) * 111000, (a[1] - b[1]) * 111000 * 0.66);
(async () => {
  const prisma = new PrismaClient();
  const { computeBusRoute } = await import('./src/lib/busRouting.js');
  const line = await prisma.ineoLine.findFirst({ where: { name: { contains: 'ourisme', mode: 'insensitive' } }, select: { outboundStops: true } });
  const pts = line.outboundStops.map((s) => ({ lat: s.lat, lng: s.lng }));
  const r = await computeBusRoute(pts, { heightM: 3.3, widthM: 2.55, lengthM: 12, weightT: 18 });
  console.log(r.engine, r.provider, r.legs.length, r.failedLegs, r.totalKm.toFixed(2), r.coords.length);
  const c = r.coords;
  let n = 0;
  for (let i = 1; i < c.length - 1; i++) if (dist(c[i - 1], c[i + 1]) < 0.4 * Math.min(dist(c[i - 1], c[i]), dist(c[i], c[i + 1])) && dist(c[i - 1], c[i]) > 6) { n++; console.log(' retour au point', i); }
  console.log('demi-tours', n);
  await prisma.$disconnect();
})();
