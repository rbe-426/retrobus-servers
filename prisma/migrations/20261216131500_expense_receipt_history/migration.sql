ALTER TABLE "finance_expense_attachments"
  DROP CONSTRAINT IF EXISTS "finance_expense_attachments_kind_check";
ALTER TABLE "finance_expense_attachments"
  ADD CONSTRAINT "finance_expense_attachments_kind_check"
  CHECK ("kind" IN ('receipt', 'transfer-proof') OR "kind" LIKE 'receipt-history-%');
