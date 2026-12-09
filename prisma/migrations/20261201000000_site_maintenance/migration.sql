-- CreateTable
CREATE TABLE "SiteMaintenance" (
    "id" TEXT NOT NULL DEFAULT 'site',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "message" TEXT,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteMaintenance_pkey" PRIMARY KEY ("id")
);
