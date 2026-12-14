import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const directory = path.resolve(process.argv[2] || 'uploads/public-news');
const types = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.pdf': 'application/pdf',
};
const prisma = new PrismaClient();
try {
  const entries = await readdir(directory, { withFileTypes: true });
  let imported = 0;
  for (const entry of entries) {
    const mimeType = types[path.extname(entry.name).toLowerCase()];
    if (!entry.isFile() || !mimeType) {
      console.warn(`Skipped unsupported entry: ${entry.name}`);
      continue;
    }
    const existing = await prisma.publicNewsMedia.findUnique({
      where: { filename: entry.name }, select: { filename: true },
    });
    if (existing) continue;
    const file = path.join(directory, entry.name);
    if ((await stat(file)).size > 50 * 1024 * 1024) {
      throw new Error(`File exceeds the 50 MB limit: ${entry.name}`);
    }
    await prisma.publicNewsMedia.create({
      data: { filename: entry.name, originalName: entry.name, mimeType, data: await readFile(file) },
      select: { filename: true },
    });
    imported++;
  }
  console.log(`Imported ${imported} public-news media files. Originals were not modified.`);
} catch (error) {
  console.error('Public-news media import failed:', error.message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
