-- GEÇİCİ DEMO: Claude Workbench kuyruğu geri eklendi (AI_PROVIDER=workbench). OpenAI kodu yerinde kalır, kullanılmaz.
-- Yalnızca yeni tablo; mevcut tablolara dokunulmaz.

-- CreateTable
CREATE TABLE "ai_jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "input" TEXT NOT NULL,
    "output" TEXT,
    "error" TEXT,
    "submitAttempts" INTEGER NOT NULL DEFAULT 0,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ai_jobs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ai_jobs_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "email_messages" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "ai_jobs_status_createdAt_idx" ON "ai_jobs"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ai_jobs_messageId_task_idx" ON "ai_jobs"("messageId", "task");

-- CreateIndex
CREATE UNIQUE INDEX "ai_jobs_messageId_task_inputHash_key" ON "ai_jobs"("messageId", "task", "inputHash");
