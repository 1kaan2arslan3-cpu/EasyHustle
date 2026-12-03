-- CreateTable
CREATE TABLE "companies" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL DEFAULT '',
    "sector" TEXT NOT NULL DEFAULT 'general',
    "description" TEXT,
    "address" TEXT,
    "city" TEXT,
    "country" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "website" TEXT,
    "taxNumber" TEXT,
    "contactName" TEXT,
    "validityDays" INTEGER NOT NULL DEFAULT 30,
    "salesTerms" JSONB,
    "logistics" JSONB,
    "customFields" JSONB,
    "logoData" BLOB,
    "logoMime" TEXT,
    "logoUpdatedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "company_members" (
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("companyId", "userId"),
    CONSTRAINT "company_members_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "company_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "products" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sku" TEXT,
    "description" TEXT,
    "category" TEXT,
    "unit" TEXT,
    "unitPrice" DECIMAL,
    "currency" TEXT,
    "minOrderQty" DECIMAL,
    "leadTime" TEXT,
    "packaging" TEXT,
    "attributes" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "products_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "company_bank_accounts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "encryptedData" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "company_bank_accounts_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "company_members_userId_idx" ON "company_members"("userId");

-- CreateIndex
CREATE INDEX "products_companyId_name_idx" ON "products"("companyId", "name");

-- CreateIndex
CREATE INDEX "company_bank_accounts_companyId_idx" ON "company_bank_accounts"("companyId");

-- ---------------------------------------------------------------------------------
-- Veri aktarımı: eski company_settings kayıtları → companies + company_members (owner).
-- Eski tablo silinmez (yedek olarak kalır). Ayarı olmayan kullanıcıların firması ilk erişimde oluşturulur.
-- "defaultPaymentTerms" artık satış koşullarındaki "paymentTerms" alanıdır.
-- ---------------------------------------------------------------------------------
CREATE TABLE "_company_settings_migration" AS
SELECT "userId",
       lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' ||
             substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) AS "companyId"
FROM "company_settings";

INSERT INTO "companies" ("id", "name", "email", "phone", "contactName", "validityDays", "salesTerms", "createdAt", "updatedAt")
SELECT m."companyId",
       s."companyName",
       NULLIF(s."email", ''),
       NULLIF(s."phone", ''),
       NULLIF(s."contactName", ''),
       s."validityDays",
       CASE WHEN s."defaultPaymentTerms" IS NOT NULL AND s."defaultPaymentTerms" <> ''
            THEN json_object('paymentTerms', s."defaultPaymentTerms") END,
       CURRENT_TIMESTAMP,
       s."updatedAt"
FROM "company_settings" s
JOIN "_company_settings_migration" m ON m."userId" = s."userId";

INSERT INTO "company_members" ("companyId", "userId", "role", "createdAt")
SELECT "companyId", "userId", 'owner', CURRENT_TIMESTAMP FROM "_company_settings_migration";

DROP TABLE "_company_settings_migration";
