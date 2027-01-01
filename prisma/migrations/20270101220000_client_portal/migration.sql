-- Espace client du site externe : comptes d'accès et rattachement des échéanciers à un client
CREATE TABLE "client_portal_accounts" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT true,
    "temporaryPasswordExpiresAt" TIMESTAMP(3),
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "avatar" BYTEA,
    "avatarMime" TEXT,
    "lastLoginAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "client_portal_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "client_portal_accounts_clientId_key" ON "client_portal_accounts"("clientId");
CREATE UNIQUE INDEX "client_portal_accounts_identifier_key" ON "client_portal_accounts"("identifier");
CREATE UNIQUE INDEX "client_portal_accounts_email_key" ON "client_portal_accounts"("email");

ALTER TABLE "client_portal_accounts" ADD CONSTRAINT "client_portal_accounts_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "FinanceClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "scheduled_operations" ADD COLUMN "clientId" TEXT;
CREATE INDEX "scheduled_operations_clientId_idx" ON "scheduled_operations"("clientId");
