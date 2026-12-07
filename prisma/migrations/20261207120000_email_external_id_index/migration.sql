-- Gmail eşitlemesi: kayıtlı e-postalar sağlayıcı kimliğiyle (externalId) firma bazında aranır.
-- Yalnızca indeks; veri değişmez.

-- CreateIndex
CREATE INDEX "email_messages_companyId_externalId_idx" ON "email_messages"("companyId", "externalId");
