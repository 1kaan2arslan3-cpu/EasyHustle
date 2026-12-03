-- AlterTable
ALTER TABLE "email_messages" ADD COLUMN "externalId" TEXT;
ALTER TABLE "email_messages" ADD COLUMN "externalThreadId" TEXT;
ALTER TABLE "email_messages" ADD COLUMN "proformaId" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN "dimensions" TEXT;
ALTER TABLE "products" ADD COLUMN "leadTimeDays" INTEGER;
ALTER TABLE "products" ADD COLUMN "productionCapacity" DECIMAL;
ALTER TABLE "products" ADD COLUMN "stockQuantity" DECIMAL;

-- CreateTable
CREATE TABLE "proformas" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "threadId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "currency" TEXT NOT NULL,
    "total" DECIMAL NOT NULL,
    "data" JSONB NOT NULL,
    "pdf" BLOB NOT NULL,
    "createdByUserId" TEXT,
    "sentAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "proformas_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "oauth_states" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "stateHash" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "displayName" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_company_mailboxes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'imap',
    "emailAddress" TEXT NOT NULL,
    "displayName" TEXT,
    "imapHost" TEXT,
    "imapPort" INTEGER,
    "imapSecure" BOOLEAN NOT NULL DEFAULT true,
    "smtpHost" TEXT,
    "smtpPort" INTEGER,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT true,
    "username" TEXT,
    "encryptedSecret" TEXT NOT NULL,
    "gmailHistoryId" TEXT,
    "sendVia" TEXT NOT NULL DEFAULT 'smtp',
    "status" TEXT NOT NULL DEFAULT 'unverified',
    "lastError" TEXT,
    "verifiedAt" DATETIME,
    "lastSyncAt" DATETIME,
    "lastUid" INTEGER NOT NULL DEFAULT 0,
    "uidValidity" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "company_mailboxes_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_company_mailboxes" ("companyId", "createdAt", "displayName", "emailAddress", "encryptedSecret", "id", "imapHost", "imapPort", "imapSecure", "lastError", "lastSyncAt", "lastUid", "sendVia", "smtpHost", "smtpPort", "smtpSecure", "status", "uidValidity", "updatedAt", "username", "verifiedAt") SELECT "companyId", "createdAt", "displayName", "emailAddress", "encryptedSecret", "id", "imapHost", "imapPort", "imapSecure", "lastError", "lastSyncAt", "lastUid", "sendVia", "smtpHost", "smtpPort", "smtpSecure", "status", "uidValidity", "updatedAt", "username", "verifiedAt" FROM "company_mailboxes";
DROP TABLE "company_mailboxes";
ALTER TABLE "new_company_mailboxes" RENAME TO "company_mailboxes";
CREATE UNIQUE INDEX "company_mailboxes_companyId_key" ON "company_mailboxes"("companyId");
CREATE TABLE "new_email_threads" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "customerEmail" TEXT NOT NULL,
    "customerName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new',
    "customerCompany" TEXT,
    "request" JSONB,
    "evaluation" JSONB,
    "decision" TEXT,
    "deadlineDate" DATETIME,
    "deadlineText" TEXT,
    "completedAt" DATETIME,
    "lastMessageAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "email_threads_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_email_threads" ("companyId", "createdAt", "customerEmail", "customerName", "id", "lastMessageAt", "status", "subject", "updatedAt") SELECT "companyId", "createdAt", "customerEmail", "customerName", "id", "lastMessageAt", "status", "subject", "updatedAt" FROM "email_threads";
DROP TABLE "email_threads";
ALTER TABLE "new_email_threads" RENAME TO "email_threads";
CREATE INDEX "email_threads_companyId_lastMessageAt_idx" ON "email_threads"("companyId", "lastMessageAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "proformas_companyId_createdAt_idx" ON "proformas"("companyId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "proformas_companyId_number_key" ON "proformas"("companyId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_states_stateHash_key" ON "oauth_states"("stateHash");

-- Eski konuşma durumlarını yeni takip etiketlerine çevir
UPDATE "email_threads" SET "status" = 'new' WHERE "status" = 'open';
UPDATE "email_threads" SET "status" = 'awaiting_approval' WHERE "status" = 'needs_review';
UPDATE "email_threads" SET "status" = 'awaiting_customer' WHERE "status" = 'replied';
UPDATE "email_threads" SET "status" = 'error' WHERE "status" = 'failed';