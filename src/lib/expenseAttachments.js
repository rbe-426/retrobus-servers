import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class ExpenseAttachmentError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export const expenseAttachmentSchema = `
  CREATE TABLE IF NOT EXISTS "finance_expense_attachments" (
    "reportId" TEXT NOT NULL REFERENCES "finance_expense_reports"("id") ON DELETE CASCADE,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('receipt', 'transfer-proof') OR "kind" LIKE 'receipt-history-%'),
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("reportId", "kind")
  );
`;

export const expenseAttachmentHistorySchema = `
  ALTER TABLE "finance_expense_attachments"
    DROP CONSTRAINT IF EXISTS "finance_expense_attachments_kind_check";
  ALTER TABLE "finance_expense_attachments"
    ADD CONSTRAINT "finance_expense_attachments_kind_check"
    CHECK ("kind" IN ('receipt', 'transfer-proof') OR "kind" LIKE 'receipt-history-%');
`;

export async function replaceExpenseReceipt(tx, report, file, root) {
  // Archive the previous bytes before selecting the new receipt; caller owns the transaction.
  await loadExpenseAttachment(tx, report, 'receipt', root);
  const historyKind = `receipt-history-${randomUUID()}`;
  await tx.$executeRaw`
    UPDATE "finance_expense_attachments" SET "kind" = ${historyKind}
    WHERE "reportId" = ${report.id} AND "kind" = 'receipt'
  `;
  await storeExpenseAttachment(tx, report.id, 'receipt', file);
}

export function expenseAttachmentType(data) {
  if (data.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  return 'application/octet-stream';
}

export async function storeExpenseAttachment(db, reportId, kind, file, { preserveExisting = false } = {}) {
  const data = file.buffer;
  if (!Buffer.isBuffer(data) || !data.length) throw new Error('Pièce jointe vide ou illisible.');
  const mimeType = expenseAttachmentType(data);
  const fileName = path.basename(file.originalname.replaceAll('\\', '/')).replace(/[\r\n]/g, '');
  const inserted = await db.$executeRaw`
    INSERT INTO "finance_expense_attachments" ("reportId", "kind", "fileName", "mimeType", "data")
    VALUES (${reportId}, ${kind}, ${fileName}, ${mimeType}, ${data})
    ON CONFLICT ("reportId", "kind") DO NOTHING
  `;
  if (!inserted && !preserveExisting) throw new ExpenseAttachmentError('Une pièce jointe est déjà archivée. Elle n’a pas été remplacée.', 409);
}

export async function loadExpenseAttachment(db, report, kind, root) {
  const rows = await db.$queryRaw`
    SELECT "fileName", "mimeType", "data" FROM "finance_expense_attachments"
    WHERE "reportId" = ${report.id} AND "kind" = ${kind}
  `;
  if (rows.length) return rows[0];
  const legacy = await readLegacyExpenseAttachment(report, kind, root);
  if (!legacy) return null;
  await storeExpenseAttachment(db, report.id, kind, { buffer: legacy.data, originalname: legacy.fileName }, { preserveExisting: true });
  return loadExpenseAttachment(db, report, kind, root);
}

export async function readLegacyExpenseAttachment(report, kind, root) {
  // Recover legacy files only from known local directories, never from arbitrary URLs.
  let directory;
  let storedName;
  let fileName;
  if (kind === 'transfer-proof') {
    directory = path.join(root, 'private_uploads', 'ndf-transfer-proofs');
    storedName = report.transferProofStoredName;
    fileName = report.transferProofFileName;
  } else {
    directory = path.join(root, 'uploads');
    const url = report.fileUrl || report.attachmentUrl;
    if (!url) return null;
    const pathname = new URL(url, 'http://local').pathname;
    if (!/^\/uploads\/[^/]+$/.test(pathname)) return null;
    storedName = decodeURIComponent(pathname.slice('/uploads/'.length));
    fileName = report.fileName || report.attachmentFileName;
  }
  if (!storedName || storedName.includes('\\') || storedName !== path.basename(storedName) || storedName === '.' || storedName === '..') return null;
  let data;
  try { data = await readFile(path.join(directory, storedName)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return { data, fileName: fileName || storedName, mimeType: expenseAttachmentType(data) };
}

export function sendExpenseAttachment(res, attachment) {
  const data = Buffer.from(attachment.data);
  const mimeType = expenseAttachmentType(data);
  const disposition = mimeType === 'application/octet-stream' ? 'attachment' : 'inline';
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(attachment.fileName).replace(/'/g, '%27')}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.send(data);
}
