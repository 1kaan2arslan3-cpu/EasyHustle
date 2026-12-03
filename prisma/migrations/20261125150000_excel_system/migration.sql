-- Excel / tablo sistemi: içe aktarma işleri, değişiklik kaydı (geri alma), denetim kaydı, Microsoft bağlantısı,
-- bağlı çalışma kitapları, siparişler; ürünlerde firma içinde tekil SKU anahtarı; OAuth durumunda sağlayıcı alanı.
-- AlterTable
ALTER TABLE "products" ADD COLUMN "skuKey" TEXT;

-- CreateTable
CREATE TABLE "import_jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'upload',
    "fileName" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "sheetName" TEXT,
    "mapping" JSONB,
    "mappingHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'preview',
    "totals" JSONB,
    "issues" JSONB,
    "rows" JSONB,
    "error" TEXT,
    "appliedAt" DATETIME,
    "rolledBackAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "import_jobs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "import_changes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "jobId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "import_changes_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "import_jobs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "detail" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_logs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "microsoft_connections" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "accountEmail" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "tenantId" TEXT,
    "encryptedToken" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastError" TEXT,
    "connectedByUserId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "microsoft_connections_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "synced_workbooks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "driveId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "webUrl" TEXT,
    "direction" TEXT NOT NULL DEFAULT 'import',
    "sheetName" TEXT,
    "reportType" TEXT,
    "lastETag" TEXT,
    "lastSyncedAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'ok',
    "lastError" TEXT,
    "conflict" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "synced_workbooks_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "companyId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "proformaId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'confirmed',
    "orderDate" DATETIME NOT NULL,
    "customerName" TEXT,
    "customerCompany" TEXT,
    "customerEmail" TEXT,
    "country" TEXT,
    "currency" TEXT NOT NULL,
    "total" DECIMAL NOT NULL,
    "notes" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "orders_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "order_lines" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "productId" TEXT,
    "sku" TEXT,
    "name" TEXT NOT NULL,
    "quantity" DECIMAL NOT NULL,
    "unit" TEXT,
    "unitPrice" DECIMAL NOT NULL,
    "total" DECIMAL NOT NULL,
    CONSTRAINT "order_lines_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_oauth_states" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "stateHash" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'google',
    "codeVerifier" TEXT NOT NULL,
    "displayName" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_oauth_states" ("codeVerifier", "companyId", "createdAt", "displayName", "expiresAt", "id", "stateHash", "userId") SELECT "codeVerifier", "companyId", "createdAt", "displayName", "expiresAt", "id", "stateHash", "userId" FROM "oauth_states";
DROP TABLE "oauth_states";
ALTER TABLE "new_oauth_states" RENAME TO "oauth_states";
CREATE UNIQUE INDEX "oauth_states_stateHash_key" ON "oauth_states"("stateHash");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "import_jobs_companyId_createdAt_idx" ON "import_jobs"("companyId", "createdAt");

-- CreateIndex
CREATE INDEX "import_jobs_companyId_fileHash_idx" ON "import_jobs"("companyId", "fileHash");

-- CreateIndex
CREATE INDEX "import_changes_jobId_idx" ON "import_changes"("jobId");

-- CreateIndex
CREATE INDEX "import_changes_companyId_productId_idx" ON "import_changes"("companyId", "productId");

-- CreateIndex
CREATE INDEX "audit_logs_companyId_createdAt_idx" ON "audit_logs"("companyId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "microsoft_connections_companyId_key" ON "microsoft_connections"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "synced_workbooks_companyId_driveId_itemId_key" ON "synced_workbooks"("companyId", "driveId", "itemId");

-- CreateIndex
CREATE INDEX "orders_companyId_orderDate_idx" ON "orders"("companyId", "orderDate");

-- CreateIndex
CREATE UNIQUE INDEX "orders_companyId_number_key" ON "orders"("companyId", "number");

-- CreateIndex
CREATE INDEX "order_lines_orderId_idx" ON "order_lines"("orderId");

-- CreateIndex
CREATE INDEX "order_lines_companyId_productId_idx" ON "order_lines"("companyId", "productId");

-- SKU anahtarını doldur (boşluksuz, ASCII büyük harf). Aynı firmada aynı anahtara sahip birden fazla ürün varsa
-- yalnızca en eskisine anahtar verilir; diğerleri silinmez, anahtarsız kalır (bir sonraki düzenlemede uyarılır).
UPDATE "products" SET "skuKey" = UPPER(REPLACE(REPLACE(TRIM("sku"), ' ', ''), char(9), ''))
WHERE "sku" IS NOT NULL AND TRIM("sku") <> ''
  AND "id" = (
    SELECT p2."id" FROM "products" p2
    WHERE p2."companyId" = "products"."companyId"
      AND UPPER(REPLACE(REPLACE(TRIM(p2."sku"), ' ', ''), char(9), '')) = UPPER(REPLACE(REPLACE(TRIM("products"."sku"), ' ', ''), char(9), ''))
    ORDER BY p2."createdAt", p2."id" LIMIT 1
  );

-- CreateIndex
CREATE UNIQUE INDEX "products_companyId_skuKey_key" ON "products"("companyId", "skuKey");
