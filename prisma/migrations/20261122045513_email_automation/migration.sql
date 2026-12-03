-- CreateTable
CREATE TABLE "company_mailboxes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "emailAddress" TEXT NOT NULL,
    "displayName" TEXT,
    "imapHost" TEXT NOT NULL,
    "imapPort" INTEGER NOT NULL,
    "imapSecure" BOOLEAN NOT NULL DEFAULT true,
    "smtpHost" TEXT,
    "smtpPort" INTEGER,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT true,
    "username" TEXT NOT NULL,
    "encryptedSecret" TEXT NOT NULL,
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

-- CreateTable
CREATE TABLE "email_automation_settings" (
    "companyId" TEXT NOT NULL PRIMARY KEY,
    "mode" TEXT NOT NULL DEFAULT 'manual',
    "processingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "autoSendMinConfidence" REAL NOT NULL DEFAULT 0.8,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "email_automation_settings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "email_threads" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "customerEmail" TEXT NOT NULL,
    "customerName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "lastMessageAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "email_threads_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "email_messages" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "inReplyTo" TEXT,
    "references" TEXT,
    "fromAddress" TEXT NOT NULL,
    "fromName" TEXT,
    "toAddress" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "textBody" TEXT NOT NULL,
    "attachments" JSONB,
    "receivedAt" DATETIME,
    "sentAt" DATETIME,
    "sourceMessageId" TEXT,
    "ai" JSONB,
    "flags" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME,
    "lastError" TEXT,
    "providerMessageId" TEXT,
    "deliveryMode" TEXT,
    "approvedByUserId" TEXT,
    "approvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "email_messages_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "email_threads" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "email_events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "threadId" TEXT,
    "messageId" TEXT,
    "type" TEXT NOT NULL,
    "actorUserId" TEXT,
    "detail" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_events_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "company_mailboxes_companyId_key" ON "company_mailboxes"("companyId");

-- CreateIndex
CREATE INDEX "email_threads_companyId_lastMessageAt_idx" ON "email_threads"("companyId", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "email_messages_sourceMessageId_key" ON "email_messages"("sourceMessageId");

-- CreateIndex
CREATE INDEX "email_messages_companyId_status_idx" ON "email_messages"("companyId", "status");

-- CreateIndex
CREATE INDEX "email_messages_threadId_createdAt_idx" ON "email_messages"("threadId", "createdAt");

-- CreateIndex
CREATE INDEX "email_messages_status_nextAttemptAt_idx" ON "email_messages"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "email_messages_companyId_messageId_key" ON "email_messages"("companyId", "messageId");

-- CreateIndex
CREATE INDEX "email_events_companyId_createdAt_idx" ON "email_events"("companyId", "createdAt");
