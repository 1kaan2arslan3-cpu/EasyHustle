-- Claude Workbench (geçici demo kuyruğu) kaldırıldı; AI artık API anahtarıyla (OpenAI / Anthropic) çalışır.
-- Yalnızca ai_jobs tablosu silinir; diğer tablolara dokunulmaz.

-- DropTable
PRAGMA foreign_keys=off;
DROP TABLE "ai_jobs";
PRAGMA foreign_keys=on;
