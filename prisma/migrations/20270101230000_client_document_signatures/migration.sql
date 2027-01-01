-- Preuves des signatures électroniques faites par les clients depuis leur espace
CREATE TABLE "client_document_signatures" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "documentNumber" TEXT NOT NULL,
    "documentAmount" DOUBLE PRECISION NOT NULL,
    "signerName" TEXT NOT NULL,
    "signerRole" TEXT,
    "mention" TEXT NOT NULL,
    "termsVersion" TEXT NOT NULL,
    "signedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "documentHtml" TEXT NOT NULL,
    "documentSha256" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "client_document_signatures_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "client_document_signatures_documentId_key" ON "client_document_signatures"("documentId");
CREATE INDEX "client_document_signatures_clientId_idx" ON "client_document_signatures"("clientId");