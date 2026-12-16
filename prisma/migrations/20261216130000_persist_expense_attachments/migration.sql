CREATE TABLE IF NOT EXISTS "finance_expense_attachments" (
    "reportId" TEXT NOT NULL REFERENCES "finance_expense_reports"("id") ON DELETE CASCADE,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('receipt', 'transfer-proof')),
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("reportId", "kind")
);
