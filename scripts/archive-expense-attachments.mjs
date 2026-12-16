import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import {
  expenseAttachmentSchema, loadExpenseAttachment, readLegacyExpenseAttachment,
} from '../src/lib/expenseAttachments.js';

const apply = process.argv.includes('--apply');
const db = new PrismaClient();
try {
  if (apply) await db.$executeRawUnsafe(expenseAttachmentSchema);
  const [schema] = await db.$queryRaw`SELECT to_regclass('public.finance_expense_attachments') IS NOT NULL AS present`;
  const reports = await db.finance_expense_reports.findMany();
  const counts = { stored: 0, recoverable: 0, missing: 0 };
  for (const report of reports) {
    for (const kind of ['receipt', 'transfer-proof']) {
      if (kind === 'receipt' ? !(report.fileUrl || report.attachmentUrl) : !report.transferProofFileName) continue;
      const existing = schema.present ? await db.$queryRaw`
        SELECT 1 FROM "finance_expense_attachments" WHERE "reportId" = ${report.id} AND "kind" = ${kind}
      ` : [];
      if (existing.length) { counts.stored++; continue; }
      const file = apply
        ? await loadExpenseAttachment(db, report, kind, process.cwd())
        : await readLegacyExpenseAttachment(report, kind, process.cwd());
      if (file) counts[apply ? 'stored' : 'recoverable']++;
      else {
        counts.missing++;
        console.error(`Missing ${kind}: ${report.id}`);
      }
    }
  }
  console.log(apply ? 'Database archive complete:' : 'Read-only inventory (use --apply to archive):', counts);
  if (counts.missing) process.exitCode = 1;
} catch (error) {
  console.error('Expense attachment archive failed:', error.message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
