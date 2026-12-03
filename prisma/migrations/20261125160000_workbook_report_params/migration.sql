-- OneDrive'a dışa aktarılan raporun parametreleri (yalnızca yeni sütun).

-- AlterTable
ALTER TABLE "synced_workbooks" ADD COLUMN "reportParams" JSONB;
