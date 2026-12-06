# EasyHustle — Yerel Kurulum ve Demo Rehberi

Bu rehber, projeyi **sıfırdan** (boş bir bilgisayarda) çalıştırıp kayıt → e-posta doğrulama → giriş → çıkış akışını göstermek için gereken her şeyi anlatır.

Frontend (`public/`) ve backend (`server.js` + `src/`) **tek bir Node.js sunucusunda birlikte çalışır**: sunucu hem API'yi (`/api/...`) hem arayüzü aynı adresten (`http://localhost:3000`) sunar. Ayrı bir frontend sunucusu veya derleme adımı yoktur.

---

## 1. Gereksinimler

| Araç | Sürüm | Not |
|---|---|---|
| **Node.js** | **24.7 veya üstü** (LTS önerilir) | Yerleşik Argon2id şifre hash'leme bu sürümle geldi. `node --version` ile kontrol edin. |
| npm | Node.js ile gelir | |
| Git | herhangi | Yalnızca projeyi klonlamak / değişiklikleri kaydetmek için |
| Resend hesabı | isteğe bağlı | Gerçek e-posta göndermek için. Yoksa e-postalar sunucu konsoluna yazılır (bkz. §7). |

Ek veritabanı sunucusu **gerekmez**: SQLite dosyası (`data/dev.db`) otomatik oluşturulur.

---

## 2. Kurulum

```bash
git clone <repo-adresi> easyhustle
cd easyhustle
npm install
```

`npm install` sırasında Prisma istemcisi otomatik üretilir (`postinstall` → `prisma generate`, çıktı `src/generated/prisma/`, git'e eklenmez).

Ortam dosyasını oluşturun:

```powershell
# Windows (PowerShell)
Copy-Item .env.example .env
```

```bash
# macOS / Linux
cp .env.example .env
```

> Hiçbir değeri doldurmasanız da uygulama çalışır: AI yerine kural tabanlı analiz, e-posta yerine konsol çıktısı kullanılır. Yerel demo için bu yeterlidir.

---

## 3. Ortam değişkenleri

Tamamı `.env.example` dosyasında açıklamalarıyla birlikte listelidir. Yerel demo için **hiçbiri zorunlu değildir**.

| Değişken | Varsayılan | Ne zaman gerekli | Açıklama |
|---|---|---|---|
| `NODE_ENV` | `development` | — | `production` yapıldığında güvenli çerez + HTTPS kuralları devreye girer (`npm run start:prod` bunu kendisi yapar). |
| `PORT` | `3000` | Port doluysa | Sunucu portu. |
| `APP_URL` | `http://localhost:PORT` | Canlıda zorunlu (`https://`) | E-postadaki bağlantıların adresi. |
| `DATABASE_URL` | `file:./data/dev.db` | — | SQLite dosyası (proje klasörüne göre). PostgreSQL için `postgresql://...` |
| `DATA_ENCRYPTION_KEY` | *(boş)* | Banka bilgileri için | 32 baytlık anahtar (base64) — **gizli**. Firma banka hesaplarını şifreler; boşsa Banka bölümü kapalıdır. Kaybedilirse kayıtlı banka bilgileri çözülemez. |
| `BREVO_API_KEY` | *(boş)* | Yedek (isteğe bağlı) | `xkeysib-...` — **gizli**. Yalnızca `RESEND_API_KEY` boşken kullanılır (Resend ana servistir); `MAIL_FROM` zorunlu (§6.4). |
| `RESEND_API_KEY` | *(boş)* | Gerçek e-posta için | `re_...` — **gizli**. İkisi de boşsa e-postalar gönderilmez, konsola yazılır. |
| `MAIL_FROM` | `EasyHustle <onboarding@resend.dev>` | Canlıda zorunlu | Resend'de doğrulanmış alan adından gönderen adres. |
| `MAIL_REPLY_TO` | *(boş)* | — | Yanıtların gideceği adres. |
| `APP_NAME` | `EasyHustle` | — | E-postalardaki marka adı. |
| `EMAIL_VERIFICATION_TTL_HOURS` | `24` | — | Doğrulama bağlantısının süresi (1–168 saat). |
| `CORS_ORIGINS` | *(boş)* | Frontend ayrı adresteyse | Virgülle ayrılmış tam adresler. |
| `TRUST_PROXY` | `false` | Ters vekil arkasında | Hız sınırlarının gerçek IP'yi görmesi için. |
| `COOKIE_SAMESITE` | `lax` | — | `none` yalnızca canlıda + ayrı alan adındaki frontend için. |
| `OPENAI_API_KEY` | *(boş)* | AI (OpenAI, önerilen) | Boşsa (ve Anthropic anahtarı da yoksa) kural tabanlı demo modu. **Gizli.** |
| `ANTHROPIC_API_KEY` | *(boş)* | AI (Claude, alternatif) | İsteğe bağlı. **Gizli.** |
| `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `DEMO_MODE` | — | — | AI ayarları (bkz. `.env.example`). |
| `RESEND_API_URL` | `https://api.resend.com` | — | İleri düzey; yalnızca testlerde değiştirilir. |

Değerler sunucu açılırken `src/config.js` içinde doğrulanır; hatalı bir değer (ör. `re_` ile başlamayan anahtar, geçersiz `MAIL_FROM`) varsa sunucu **açıklayıcı bir mesajla başlamaz**.

---

## 4. Veritabanı (migration)

Şema `prisma/schema.prisma`, migration'lar `prisma/migrations/` klasöründedir.

| Komut | Ne zaman |
|---|---|
| `npm run db:deploy` | Mevcut migration'ları uygular (veritabanını oluşturur). **`npm run dev` ve `npm start` bunu otomatik çalıştırır.** |
| `npm run db:migrate` | Şemayı değiştirdiyseniz: yeni migration oluşturur ve uygular (yalnızca geliştirmede). |
| `npm run db:generate` | Prisma istemcisini yeniden üretir (`npm install` zaten yapar). |
| `npm run db:studio` | Veritabanını tarayıcıda görüntüler (kullanıcılar, oturumlar, token'lar). |

Veritabanını **sıfırlamak** (tüm hesaplar silinir): sunucuyu durdurun, `data/dev.db` dosyasını silin, `npm run dev` ile yeniden başlatın.

> Proje OneDrive / Dropbox gibi eşitlenen bir klasördeyse SQLite dosyası eşitleme sırasında kilitlenebilir. Gerekirse `DATABASE_URL` ile eşitlenmeyen bir yol verin (ör. `file:C:/easyhustle-data/dev.db`).

---

## 5. Çalıştırma

| Komut | Ne yapar |
|---|---|
| `npm run dev` | **Yerel demo / geliştirme.** Migration'ları uygular, sunucuyu başlatır, kod değişince yeniden başlar. |
| `npm start` | Migration'ları uygular, sunucuyu başlatır (otomatik yeniden başlatma yok). |
| `npm run start:prod` | Canlı ortam modu (`NODE_ENV=production`; `APP_URL=https://...` gerekir). |
| `npm test` | Tüm testler (geçici veritabanlarıyla; çalışan sunucuya ihtiyaç duymaz). |
| `npm run health` | Çalışan sunucunun sağlık kontrolü. |

Başarılı açılışta konsolda şunlara benzer satırlar görünür:

```
EasyHustle → http://localhost:3000  (development)
Sağlık kontrolü: http://localhost:3000/api/health
Mod: DEMO (kural tabanlı) — AI için .env dosyasına OPENAI_API_KEY ekleyin.
Veritabanı: file:.../data/dev.db
E-posta: geliştirme modu (gönderilmez, konsola yazılır) — göndermek için .env dosyasına RESEND_API_KEY ekleyin.
```

Tarayıcıda **http://localhost:3000** adresini açın. Sunucuyu durdurmak için konsolda `Ctrl+C`.

---

## 6. Resend kurulumu (gerçek e-posta için)

### 6.1 Hesap ve API anahtarı

1. https://resend.com adresinde ücretsiz hesap açın ve e-posta adresinizi doğrulayın.
2. **API Keys → Create API Key**
   - Name: `easyhustle-local` (istediğiniz ad)
   - Permission: **Sending access** (yalnızca gönderim — tam erişim vermeyin)
   - Domain: alan adı doğruladıysanız onunla sınırlayın
3. Oluşan anahtar (`re_...`) **yalnızca bir kez** gösterilir. `.env` dosyasına yazın:
   ```
   RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxx
   ```
   Anahtarı koda, ekran görüntülerine, sohbetlere veya git'e koymayın. Sızdığından şüphelenirseniz Resend panelinden silip yenisini oluşturun.

### 6.2 Hızlı deneme (alan adı olmadan)

`MAIL_FROM` boş bırakılırsa gönderen `EasyHustle <onboarding@resend.dev>` olur. Bu test göndericisi **yalnızca Resend hesabınızı açtığınız e-posta adresine** gönderebilir. Demo için bu adresle kayıt olun; başka adreslere gönderim Resend tarafından reddedilir (uygulama bu durumda "gönderilemedi" der, "gönderildi" demez).

### 6.3 Kendi alan adınızı doğrulama (herkese gönderim için)

1. Resend → **Domains → Add Domain** → alan adınızı yazın (öneri: alt alan adı, ör. `mail.alanadiniz.com`). Bölge olarak kullanıcılarınıza yakın olanı seçin.
2. Resend'in gösterdiği DNS kayıtlarını alan adınızın DNS paneline (Cloudflare, GoDaddy, Natro vb.) **birebir** ekleyin:
   - **DKIM** — `TXT` kaydı (`resend._domainkey...`): e-postaların sizin adınıza imzalanması
   - **SPF** — `TXT` kaydı (`v=spf1 include:...`) ve geri dönüşler için **MX** kaydı (gönderim alt alan adında)
   - **DMARC** (önerilir) — `_dmarc` adında `TXT` kaydı, ör. `v=DMARC1; p=none;`
3. Resend'de **Verify DNS Records** deyin. DNS yayılması birkaç dakikadan birkaç saate kadar sürebilir; durum **Verified** olunca hazırsınız.
4. `.env`:
   ```
   MAIL_FROM="EasyHustle <no-reply@mail.alanadiniz.com>"
   MAIL_REPLY_TO=destek@alanadiniz.com
   ```
5. Sunucuyu yeniden başlatın. Konsolda `E-posta: Resend ile gönderiliyor (gönderen: ...)` görünmelidir.

> Ücretsiz planın günlük / aylık gönderim limitleri vardır; güncel limitler için Resend fiyatlandırma sayfasına bakın. Gönderim geçmişi ve hatalar Resend panelinde **Emails / Logs** altında görünür.

### 6.4 Yedek: Brevo (yalnızca Resend kullanılmıyorsa)

Ana e-posta servisi Resend'dir: `RESEND_API_KEY` tanımlıysa Brevo **hiç kullanılmaz**. Brevo yalnızca `RESEND_API_KEY` boşken devreye girer; doğruladığınız tek bir e-posta adresinden (ör. Gmail) gönderir ve HTTPS API kullandığı için SMTP'yi engelleyen platformlarda (Railway Trial/Hobby) da çalışır.

1. https://www.brevo.com → ücretsiz hesap açın (ücretsiz planda günde 300 e-posta).
2. **Senders, Domains & Dedicated IPs → Senders → Add a sender** → gönderen adı `EasyHustle`, e-posta: kendi Gmail adresiniz. Brevo'nun bu adrese gönderdiği onay e-postasındaki bağlantıya tıklayın.
3. **SMTP & API → API Keys → Generate a new API key** → `xkeysib-` ile başlayan anahtarı kopyalayın (**gizli**; SMTP anahtarı `xsmtpsib-` değil, API anahtarı gerekir).
4. `.env` dosyasına (ve canlıda Railway → Variables'a) **kendiniz** yazın:
   ```
   BREVO_API_KEY=xkeysib-xxxxxxxx
   MAIL_FROM="EasyHustle <adiniz@gmail.com>"
   ```
   `MAIL_FROM`, 2. adımda doğruladığınız adresle **aynı** olmalıdır (Brevo ile zorunlu).
5. Sunucuyu yeniden başlatın. Konsolda `E-posta: Brevo ile gönderiliyor (gönderen: ...)` görünmelidir.

> Alan adı doğrulaması olmadan Gmail adresiyle gönderilen e-postalar bazı alıcılarda **spam** klasörüne düşebilir; kullanıcılara spam klasörüne bakmalarını söyleyin. Gönderim geçmişi Brevo → **Transactional → Logs** altındadır. Brevo bazı yeni hesaplarda gönderimi açmadan önce kısa bir hesap onayı isteyebilir.

---

## 7. E-posta doğrulamayı test etme

### A) Resend olmadan (varsayılan, yerel demo)

1. `npm run dev` ile başlatın, http://localhost:3000 adresini açın.
2. **Kayıt olun** → ad soyad, e-posta (gerçek olması gerekmez, ör. `demo@example.test`), güçlü bir şifre.
3. Pencere "… e-posta servisi tanımlı olmadığı için … doğrulama e-postası **gönderilmedi**. (Geliştirme ortamında bağlantı sunucu konsoluna yazılır.)" der; sayfada sarı "e-posta adresiniz doğrulanmadı" uyarısı görünür.
4. Sunucu konsolunda şu bloğu bulun:
   ```
   [e-posta · geliştirme modu, GÖNDERİLMEDİ]
   Kime: demo@example.test
   ...
   http://localhost:3000/#verify=XXXXXXXX...
   ```
5. Bu bağlantıyı **aynı tarayıcıda** açın → "E-posta adresiniz doğrulandı" bildirimi, sarı uyarı kaybolur.
6. Aynı bağlantıyı tekrar açın → "geçersiz, süresi dolmuş veya daha önce kullanılmış" mesajı (tek kullanımlık).

### B) Resend ile (gerçek e-posta)

1. §6'daki gibi `RESEND_API_KEY` (ve alan adınız varsa `MAIL_FROM`) ayarlayıp sunucuyu yeniden başlatın.
2. Gelen kutunuza erişebildiğiniz bir adresle kayıt olun (alan adı doğrulamadıysanız: Resend hesabınızın adresi).
3. Pencere "**…adresine bir doğrulama bağlantısı gönderdik**" der. E-postadaki **E-posta adresimi doğrula** butonuna tıklayın (gelmezse spam klasörü).
4. E-posta gelmediyse: Resend → **Emails** sayfasında gönderimin durumuna bakın; uyarıdaki **Doğrulama e-postasını tekrar gönder** ile yenisini isteyin (60 sn bekleme, saatte en fazla 5). Yeni bağlantı gelince eskisi geçersiz olur.

> E-postadaki bağlantı `APP_URL` ile oluşturulur. Telefonda açacaksanız `localhost` çalışmaz; bağlantıyı bilgisayardaki tarayıcıda açın.

---

## 7.5 Firma Bilgileri

Sağ üstteki **Firma bilgileri** butonu (giriş yapmış kullanıcı) beş bölümlü bir pencere açar. Her bölüm ayrı kaydedilir; yalnızca firma adı ve ürün adı zorunludur.

| Bölüm | İçerik |
|---|---|
| Temel bilgiler | Logo (PNG/JPEG/WebP, otomatik küçültülür), firma adı, sektör, açıklama, iletişim, adres, vergi no |
| Ürünler | Ürün ekle / düzenle / sil; fiyat, para birimi, birim, MOQ, tedarik süresi, paketleme. Seçilen sektöre özel alanlar (ör. tekstilde kumaş içeriği, gramaj) + serbest ek özellikler |
| Satış koşulları | Ödeme yöntemleri ve koşulları, Incoterms, teslimat bölgeleri, üretim süresi, nakliye, sipariş/iade şartları, menşei, teklif geçerliliği, **AI için özel talimatlar** |
| Paketleme ve lojistik | Paketleme türü, koli içi adet, koli ölçüsü, palet, brüt/net ağırlık, sevkiyat kapasitesi |
| Banka | Banka hesapları (IBAN sağlaması yapılır); şifreli saklanır, yalnızca firma yöneticileri görür. `DATA_ENCRYPTION_KEY` gerekir |

**Veri modeli:** her firmanın benzersiz bir `company_id`'si vardır (`companies` tablosu). Kullanıcılar firmaya `company_members` ile bağlıdır (rol: `owner` / `admin` / `member`); ürünler (`products`) ve banka hesapları (`company_bank_accounts`) `companyId` ile firmaya aittir. API her istekte üyeliği kontrol eder; başka bir firmanın verisine erişim 404 döner. Gelecekteki otomatik yanıt sistemi için `GET /api/companies/:companyId/ai-context` yalnızca o firmanın aktif ürünlerini, koşullarını ve talimatlarını döner (banka bilgileri hariç).

**Yeni sektör / alan eklemek:** `src/company/sectors.js` dosyasına sektör ve ürün alanlarını ekleyin; arayüz alanları otomatik gösterir, veritabanı değişikliği gerekmez.

**Yedek:** `company_profile` migration'ı eski `company_settings` kayıtlarını firmalara aktarır; eski tablo silinmez. Veritabanını elle yedeklemek için sunucuyu durdurup `data/dev.db` dosyasını kopyalayın.

---

## 7.6 AI satış temsilcisi (e-posta otomasyonu)

Firmanın gerçek posta kutusuna gelen müşteri e-postalarını otomatik okur, talebi **firmanın kayıtlı envanteriyle** karşılaştırır, gerekirse proforma PDF oluşturur ve yanıtı aynı yetkilendirilmiş hesaptan gönderir. Demo / simülasyon yoktur.

**Akış (her gelen e-posta):** al → gönderen/konu/içerik oku → AI talebi çıkarır (ürün, miktar, ölçü, paketleme, teslim şekli, adres, son tarih, ödeme) → firma (company_id) posta kutusu kaydından belirlenir → **backend** envanteri kontrol edip karar verir → proforma (istenmişse ve tüm bilgiler kayıtlıysa) → AI yalnızca doğrulanmış gerçeklerle yanıt yazar → güvenlik kontrolü → otomatik gönderim veya firma onayı → her adım veritabanına kaydedilir.

**Karar (AI değil, backend verir):**
- *Karşılanabilir* — ürün kayıtlı, fiyat kayıtlı, miktar stok (+ kayıtlı üretim kapasitesi) ile karşılanıyor, ölçü/paketleme/teslim şekli/ödeme koşulu uygun, son tarih kayıtlı üretim süresine yetiyor.
- *Kısmen* — eksik müşteri bilgisi, kayıtlı olmayan (bilinmeyen) firma verisi veya kısıt (ör. 10.000 istendi, en fazla 5.000 karşılanabiliyor). Kesin kabul verilmez.
- *Karşılanamaz* — ürün kayıtlı değil veya stok/kapasite hiç yok. Sipariş kabul edilmez, gerçek durum bildirilir.
Kayıtlı olmayan her değer "bilinmiyor" sayılır ve asla "uygun" kabul edilmez. Kararda kullanılan kayıtlı veriler talep kaydında saklanır.

**Envanter alanları (Firma bilgileri → Ürünler → Envanter ve üretim):** stok miktarı, üretim kapasitesi (kayıtlı üretim süresi içinde stoğa ek üretilebilecek en fazla miktar), üretim süresi (gün), ölçüler. Boş alan = bilinmiyor.

**Firma sahibi için (teknik ayar yok):** ⚙ → **Gmail Hesabını Bağla** → Google'ın kendi ekranında hesabı seçip izin verir → otomatik olarak EasyHustle e-posta ayarlarına döner ve "E-posta hesabınız başarıyla bağlandı" mesajını görür. Firma sahibinden Client ID, secret, IMAP/SMTP, port veya API anahtarı **istenmez**; sorun olursa (izin reddedildi, bir izin kutusu işaretlenmedi, oturum düştü, hesap başka firmaya bağlı vb.) ekranda anlaşılır bir hata ve tekrar deneme butonu görünür.

**Platform yöneticisi için — tek seferlik Google Cloud kurulumu** (bütün firmalar bu tek OAuth uygulamasını kullanır):
1. https://console.cloud.google.com → yeni proje oluşturun.
2. *APIs & Services → Library* → **Gmail API** → Enable.
3. *Google Auth Platform / OAuth consent screen* → User type **External** → uygulama adı (EasyHustle), destek e-postası, logo, ana sayfa, gizlilik politikası adresi → *Data access (Scopes)* adımında **yalnızca** `gmail.readonly` ve `gmail.send` ekleyin (uygulama başka kapsam istemez) → test aşamasındaysanız *Test users* bölümüne bağlanacak Gmail adreslerini ekleyin.
4. *Clients / Credentials → Create OAuth client ID* → **Web application** → *Authorized redirect URIs*: `http://localhost:3000/api/oauth/google/callback` (canlıda `https://<alan-adınız>/api/oauth/google/callback`; `APP_URL` ile birebir aynı olmalı).
5. Verilen **Client ID** ve **Client secret** değerlerini `.env` dosyasına `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` olarak **kendiniz** yazın ve sunucuyu yeniden başlatın. (Bu değerler kullanıcılara hiçbir zaman gösterilmez.)

**Akışın güvenliği:** backend akışı başlatır; tek kullanımlık, 10 dakika geçerli, oturumdaki kullanıcıya bağlı `state` (CSRF koruması, veritabanında yalnızca özeti tutulur) + PKCE (S256) kullanılır. `access_type=offline` + `prompt=consent` ile kalıcı yenileme belirteci alınır; belirteç `DATA_ENCRYPTION_KEY` ile şifreli saklanır, tarayıcıya gönderilmez; erişim belirteçleri yalnızca bellekte tutulur ve süresi dolunca kullanıcı yeniden giriş yapmadan yenilenir. Bağlanan adres Gmail API'den okunur (kullanıcının yazdığı bir değere güvenilmez) ve oturumdaki firmaya (company_id) bağlanır; aynı Gmail hesabı iki firmaya bağlanamaz. Bağlantıyı yalnızca firma sahibi/yöneticisi kurabilir; kaldırınca erişim Google tarafında da iptal edilir. Oturum çerezi `COOKIE_SAMESITE=lax` (varsayılan) olmalıdır — `strict` olursa Google'dan dönüşte oturum görünmez.

**Google yayın ve doğrulama gereksinimleri (canlıya çıkmadan önce):**
- `gmail.readonly` Google'ın **kısıtlı (restricted)**, `gmail.send` **hassas (sensitive)** kapsamıdır. Gelen kutusunu okumak için kısıtlı olmayan bir alternatif yoktur.
- **Testing durumu:** yalnızca *Test users* listesindeki (en fazla 100) hesaplar bağlanabilir ve Google yenileme belirtecini **7 gün** sonra geçersiz kılar → bağlantı "yenilenmeli" durumuna düşer, firma butona tekrar basar. Yerel deneme ve pilot müşteriler için yeterlidir.
- **In production (herkese açık):** Google **uygulama doğrulaması** + kısıtlı kapsam nedeniyle Google onaylı bağımsız bir kuruluşun yaptığı yıllık **güvenlik değerlendirmesi (CASA)** gerekir; süreç birkaç hafta sürebilir ve ücretli olabilir. Doğrulama tamamlanana kadar kullanıcılar "Google bu uygulamayı doğrulamadı" uyarısı görür ve kullanıcı sayısı sınırlıdır.
- Doğrulama için hazırlanması gerekenler: kendi alan adınız (Search Console'da doğrulanmış), ana sayfa, **gizlilik politikası** (Gmail verisinin nasıl kullanıldığı + Google API Services User Data Policy "Limited Use" taahhüdü: veriler yalnızca yanıt hazırlamak için kullanılır, satılmaz, reklam için kullanılmaz, insanlar okumaz — firma onayı/destek hariç), kapsamların neden gerektiğini anlatan açıklama ve izin akışını gösteren bir **demo videosu**.
- Yalnızca kendi Google Workspace kuruluşunuz içinde kullanılacaksa User type **Internal** seçilebilir; o durumda doğrulama gerekmez (ama dışarıdaki firmalar bağlanamaz).

Bağlantı koparsa (izin kaldırıldı, belirteç süresi doldu) posta kutusu "yenilenmeli" durumuna geçer ve ayarlarda **Gmail Hesabını Yeniden Bağla** butonu görünür.

**Diğer sağlayıcılar (IMAP/SMTP):** arayüzde gösterilmez (firma sahibinden teknik bilgi istenmez). Backend'deki IMAP/SMTP desteği yalnızca ileride gerekirse kullanılmak üzere korunmuştur.

**AI:** `OPENAI_API_KEY` gerekir (OpenAI, varsayılan model `gpt-6-luna`; alternatif: `ANTHROPIC_API_KEY` ile Claude) — bkz. §7.7. Yoksa e-postalar alınır, "Yeni talep" olarak bekler ve anahtar eklenince işlenir. AI başka firmaların verisini ve banka bilgilerini görmez; müşteri e-postasındaki talimatlar sistem kurallarını değiştiremez.

**Proforma:** müşteri proforma istediğinde ve tüm zorunlu bilgiler (kayıtlı fiyat, miktar, alıcı, kabul edilen teslim şekli, ödeme koşulu; CFR/CIF/DAP gibi navlun dahil teslimlerde navlun bedeli) varsa PDF oluşturulur, saklanır, talebe bağlanır ve e-postaya eklenir. Eksik bilgi varsa üretilmez; yetkili navlun bedelini girerek taslak ekranından oluşturabilir. Tutarlar backend'de hesaplanır ve PDF'ten önce yeniden doğrulanır. Belge resmi fatura / e-fatura değildir.

**Gönderim kontrolü:** varsayılan **Manuel onay**. **Otomatik gönderim** açıksa yalnızca *karşılanabilir* talepler ve yalnızca eksik bilgi isteyen yanıtlar (taahhüt içermeyen) doğrudan gönderilir; kısmi/karşılanamaz talepler, kayıt dışı fiyat/tutar/süre, indirim, hassas konular, şüpheli e-postalar, eksik proforma bilgisi her zaman onaya düşer.

**Yanıtlananlar ekranı (üst bar):** müşteri, talep (ürün/miktar/ölçü), uygunluk, geçen süre, müşterinin son tarihi ve kalan gün (yalnızca e-postada açıkça yazıyorsa), kayıtlı üretim süresi, aciliyet ve durum etiketi (Yeni talep, AI tarafından analiz edildi, Otomatik cevaplandı, Proforma gönderildi, Firma onayı bekliyor, Müşteri cevabı bekleniyor, Bilgi eksik, Envantere uygun değil, Tamamlandı, Hata oluştu). Satıra tıklayınca tüm yazışma, envanter kontrolü, proforma ve işlem geçmişi açılır.

**Güvenilirlik:** aynı e-posta (Message-ID / Gmail kimliği) iki kez işlenmez; her e-postaya tek taslak; aynı yanıt iki kez gönderilmez. Hata durumunda e-posta kaybolmaz: 1, 5, 15, 60, 180 dk sonra en fazla 5 kez tekrar denenir. Otomatik yanıtlar ve sistem adresleri yanıtlanmaz.

> **Canlı ortam notu:** Gmail API HTTPS kullanır (Railway SMTP engelinden etkilenmez). IMAP/SMTP ile bağlanan hesaplarda Railway Trial/Hobby SMTP'yi engeller.

### 7.7 AI sağlayıcısı (OpenAI / Claude)

**Kurulum (OpenAI):** `.env` dosyasına `OPENAI_API_KEY=...` ekleyip sunucuyu yeniden başlatın. Başlangıçta `Mod: AI (OpenAI · gpt-6-luna)` yazar. Anahtar yalnızca sunucuda kullanılır; tarayıcıya, kayıtlara veya hata mesajlarına yazılmaz.

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `OPENAI_API_KEY` | *(boş)* | OpenAI API anahtarı. **Gizli.** |
| `OPENAI_MODEL` | `gpt-6-luna` | Düşük maliyetli katman; Structured Outputs destekli bir model seçilmeli. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI uyumlu başka bir uç için. |
| `OPENAI_TIMEOUT_MS` | `90000` | İstek zaman aşımı. |
| `AI_PROVIDER` | *(otomatik)* | İki anahtar da varsa `openai` veya `anthropic`. Belirtilmezse önce OpenAI. |

**Mimari** (`src/ai/select.js`): satış temsilcisi (`src/mail/responder.js` → `createSalesAgent`) hangi modelle konuştuğunu bilmez; tek arayüz `structured({ task, system, user, schema })`. OpenAI adaptörü (`src/ai/openai.js`) Chat Completions + `response_format: json_schema (strict)` kullanır, ek paket gerektirmez; yanıt ayrıca zod şemasıyla doğrulanır, biçim hatasında bir kez hemen tekrar dener. Geçici hatalar (zaman aşımı, 429, 5xx) e-postayı kaybettirmez: 1, 5, 15, 60, 180 dk sonra yeniden denenir. Kredi bitmesi ve geçersiz anahtar (401) da yeniden denenir (kredi / anahtar düzeltilince e-postalar kendiliğinden işlenir). Modelin reddetmesi ve token sınırı kalıcı hatadır, tekrar denenmez; hata e-postada görünür ve "Yeniden oluştur" ile tekrar başlatılabilir. Sunucu bir e-postayı işlerken yeniden başlatılırsa e-posta 10 dakika sonra otomatik yeniden sıraya alınır.

Ticari karar (envanter, fiyat, proforma) her sağlayıcıda backend'de verilir; AI yalnızca talebi okur ve doğrulanmış gerçeklerle yanıt yazar. Gönderim firmanın moduna bağlıdır (*Manuel onay* / *Otomatik gönderim*).

**GEÇİCİ: Claude Workbench (`AI_PROVIDER=workbench`).** OpenAI kodu yerinde kalır ama kullanılmaz; anahtar `.env`'de olsa da hiçbir ücretli istek gitmez. E-postanın AI adımları (talep çıkarımı, yanıt metni) şifreli olarak `ai_jobs` kuyruğuna yazılır ve geliştirici oturumundaki Claude `npm run workbench -- next` / `answer <işId> <dosya.json>` ile cevaplar. Envanter kararı, proforma, güvenlik kontrolü ve gönderim kuralları üretimdekiyle aynıdır (firmanın modu *Otomatik* ise uygun yanıtlar gönderilir). Katalog analizi, Excel AI eşleme ve rapor asistanı bu modda AI'sız (kural tabanlı) çalışır.

- Yalnızca yerel geliştirmede açılır (`NODE_ENV=development`, `APP_URL` localhost, `DATA_ENCRYPTION_KEY`); canlı ortamda açılmaz ve sessizce OpenAI'ye de geçmez.
- Kuyruk kalıcıdır, aynı adım için tek iş oluşur, bir iş yalnızca bir kez cevaplanır; şemaya uymayan cevap reddedilir.
- OpenAI'ye dönmek için `.env`'de `AI_PROVIDER=openai` yazın (veya satırı silin) ve sunucuyu yeniden başlatın.
- Geçmiş: `20261124150000_remove_ai_workbench` tabloyu silmişti; `20261127150000_restore_ai_workbench` geri ekler.

### 7.8 Excel / tablo sistemi

**İlke:** EasyHustle veritabanı tek doğru kaynaktır; Excel yalnızca veri alışverişi ve raporlama arayüzüdür. AI veritabanına yazmaz ve hesap yapmaz. Tüm toplu değişiklikler tek transaction'dır. Excel özellikleri AI olmadan da çalışır.

| Özellik | API (`/api/companies/:companyId/…`) | Not |
|---|---|---|
| İçe aktarma (XLSX/CSV) | `POST imports` (gövde = dosya, `X-File-Name`), `PUT imports/:id/mapping`, `POST imports/:id/apply`, `POST imports/:id/rollback`, `GET imports` | Önizleme → onay → uygula → geri al. 10 MB / 20.000 satır / 100 sütun. Makrolu dosya ve zip-bomb reddedilir. |
| AI eşleme önerisi | `POST imports/:id/ai-mapping` | Yalnızca başlıklar + 5 örnek satır gider; öneri doğrulanır. |
| Dışa aktarma | `GET exports`, `GET exports/:type?format=xlsx\|csv\|json` | 8 rapor; dosya teslimden önce yeniden okunup backend değerleriyle doğrulanır. |
| AI rapor asistanı | `POST reports/assistant` `{ request }` | AI yalnızca rapor türü + parametre seçer. |
| Şablon | `GET templates/products` | Başlıklar otomatik eşlemeyle birebir uyumlu. |
| Siparişler | `GET/POST orders`, `POST orders/from-proforma/:id`, `POST orders/:id/cancel` | Satış raporlarının kaynağı. |
| OneDrive | `GET microsoft`, `POST microsoft/connect`, `GET microsoft/files`, `POST microsoft/workbooks`, `POST microsoft/workbooks/:id/sync`, `POST microsoft/workbooks/:id/resolve` | Aşağıya bakın. |

**Microsoft OneDrive kurulumu (platform yöneticisi, tek seferlik):**

1. [Microsoft Entra yönetim merkezi](https://entra.microsoft.com) → *App registrations* → *New registration*.
   - Hesap türü: *Accounts in any organizational directory and personal Microsoft accounts* (kişisel + iş hesapları).
   - Redirect URI: platform **Web**, `http://localhost:3000/api/oauth/microsoft/callback` (canlıda `https://<alan-adınız>/api/oauth/microsoft/callback`).
2. *API permissions* → Microsoft Graph → **Delegated**: `Files.ReadWrite`, `User.Read`, `offline_access`. `.All` veya `Sites.*` izinleri eklemeyin.
3. *Certificates & secrets* → *New client secret* → değeri kopyalayın (yalnızca bir kez gösterilir).
4. `.env`: `MICROSOFT_CLIENT_ID=` (Application (client) ID), `MICROSOFT_CLIENT_SECRET=`; isteğe bağlı `MICROSOFT_REDIRECT_URI`, `MICROSOFT_TENANT` (varsayılan `common`). Sunucuyu yeniden başlatın.
5. Çok kiracılı kurumsal hesaplarda Microsoft "doğrulanmış yayıncı" (Publisher verification) isteyebilir.

**Eşitleme kuralları:**
- *İçe aktarma kaynağı* (kullanıcının çalışma kitabı, salt okunur): dosya değiştiyse (eTag) indirilir ve **önizleme** oluşturulur; uygulamak kullanıcının onayındadır.
- *Dışa aktarma hedefi*: rapor OneDrive'daki `EasyHustle` klasöründe **yeni dosya** olarak oluşturulur; kullanıcının kendi çalışma kitaplarına yazılmaz. Sonraki eşitlemeler yalnızca dosya EasyHustle'ın son yazdığı sürümdeyse yazar (`If-Match`).
- Dosya bu arada değiştirildiyse **üzerine yazılmaz**: durum *çakışma* olur; kullanıcı *kopya olarak kaydet*, *açıkça üzerine yaz* (sürüm yeniden kontrol edilir) veya *bırak* seçer.
- Belirteç şifreli saklanır; Microsoft yeni yenileme belirteci verirse güncellenir. Erişim kalkarsa durum *yeniden bağlan* olur. Bağlantıyı kaldırma kaydı siler; Microsoft tek uygulama için belirteç iptali sunmadığından kullanıcı izni hesabından da kaldırabilir.
- Mevcut bir çalışma kitabının içine ayrı bir sayfa olarak yazma (Excel Workbook API) henüz yok; gerçek hesapla doğrulandıktan sonra eklenecek.

---

## 8. Demo akışı (önerilen sıra)

1. **Kayıt** — Önce zayıf bir şifre deneyin (`12345678`) → alan altında açıklama. Sonra güçlü şifreyle kayıt → doğrulama penceresi.
2. **Doğrulama** — §7'deki bağlantıyı açın → uyarı kaybolur.
3. **Uygulamayı kullanma** — Soldan bir örnek talep seçin → *Talebi analiz et* → *E-posta taslağı oluştur* → *Teklifi kaydet* (sol panelde "Kayıtlı teklifler").
4. **Çıkış** — Sağ üstte *Çıkış yap* → "Çıkış yaptınız." mesajıyla giriş penceresi.
5. **Hatalı giriş** — Yanlış şifre → "E-posta veya şifre hatalı."
6. **Giriş** — Doğru şifre → "Hoş geldiniz" ve kayıtlı teklifiniz yerinde.
7. **Aynı e-postayla kayıt** — Çıkış yapıp aynı e-postayla kayıt olmayı deneyin → "Bu e-postayla giriş yapın" bağlantısı.

---

## 9. Gizli bilgiler ve Git

`.gitignore` şunları dışarıda tutar: `.env`, `data/` (veritabanı), `src/generated/` (üretilen istemci), `node_modules/`, `test/.tmp/`, `*.log`.

Commit'ten önce kontrol:

```bash
git status --short
```

```bash
git check-ignore -v .env data/dev.db
```

`.env` veya `data/` **listede görünmemeli** (`git status`), `check-ignore` ise ikisini de göstermelidir. Repoda yalnızca `.env.example` bulunur ve içinde gerçek değer yoktur. Bir anahtar yanlışlıkla commit'lendiyse geçmişten silmek yetmez: **anahtarı sağlayıcıda iptal edip yenisini oluşturun.**

Her commit / push öncesi gizli bilgi taraması:

```bash
npm run check:secrets
```

Repoya girecek tüm dosyaları (`.gitignore` uygulanarak) ve Git geçmişini bilinen anahtar desenlerine (Resend, Anthropic, OpenAI, AWS, GitHub, Stripe, Slack, Google, özel anahtarlar, JWT, şifreli bağlantı adresleri) ve **yerel `.env` dosyanızdaki gerçek değerlere** karşı tarar. Bulunan değerleri yazdırmaz; bulgu varsa çıkış kodu 1'dir. `git add -f` ile yok sayılan bir dosyayı zorla eklemeyin.

GitHub'da repoyu oluşturduktan sonra **Settings → Code security → Secret scanning** ve **Push protection** özelliklerini açmanız önerilir.

---

## 10. Sorun giderme

| Belirti | Çözüm |
|---|---|
| `does not provide an export named 'argon2'` veya `.ts` dosyası yüklenemiyor | Node.js sürümü eski: 24.7+ kurun (`node --version`). |
| `Port 3000 kullanımda` | `.env` içinde `PORT=3001` (ve `APP_URL`'i de buna göre) ayarlayın veya diğer işlemi kapatın. |
| `Veritabanı tabloları oluşturulmamış` | `npm run db:deploy` çalıştırın. |
| `Geçersiz ortam değişkenleri (.env)` | Mesajdaki değişkeni düzeltin (ör. `RESEND_API_KEY` `re_` ile başlamalı). |
| Kayıt "doğrulama e-postası gönderilemedi" diyor | Resend panelinde hata: çoğunlukla doğrulanmamış alan adı veya `onboarding@resend.dev` ile başka adrese gönderim. |
| "Çok fazla deneme" (429) | Hız sınırı; mesajdaki süre kadar bekleyin veya sunucuyu yeniden başlatın (sınırlar bellekte tutulur). |
| `EPERM` / veritabanı kilitli | Eşitlenen klasör (OneDrive) kilitliyor olabilir; §4'teki not. |

---

## 11. Canlıya alma (Railway)

Repo, Railway'in doğrudan kullanacağı dosyaları içerir: `Dockerfile` (Node 24, üretim imajı), `.dockerignore` (gizli dosyalar imaja girmez), `railway.json` (Dockerfile ile derleme, `/api/health` sağlık kontrolü). Her `main` push'unda Railway otomatik yeniden yayınlar; açılışta bekleyen migration'lar uygulanır (`npm run start:prod`).

1. https://railway.com → **Login → GitHub ile giriş**.
2. **New Project → Deploy from GitHub repo** → Railway'in GitHub uygulamasına `EasyHustle` reposuna erişim izni verin → repoyu seçin. İlk derleme başlar (sağlık kontrolü, değişkenler girilene kadar başarısız olabilir — normal).
3. Servis → **Settings → Networking → Generate Domain**. Port sorulursa günlükteki `EasyHustle → http://localhost:XXXX` satırındaki portu yazın (Railway `PORT` değişkenini kendisi verir). Oluşan adres: `https://<ad>.up.railway.app`.
4. Kalıcı veritabanı: proje tuvalinde **+ Create → Volume** → bu servise bağlayın, **Mount path: `/data`**. (Volume olmadan her yeniden yayında hesaplar silinir.)
5. Servis → **Variables** → şu değişkenleri ekleyin:

   | Değişken | Değer |
   |---|---|
   | `APP_URL` | `https://<ad>.up.railway.app` (3. adımdaki adres, sonda `/` olmadan) |
   | `DATABASE_URL` | `file:/data/easyhustle.db` |
   | `TRUST_PROXY` | `true` |
   | `RESEND_API_KEY` | Resend API anahtarınız (`re_...`, §6) — **kendiniz yapıştırın**, başka yere yazmayın |
   | `MAIL_FROM` | Resend'de **doğrulanmış alan adınızdan** bir adres, ör. `EasyHustle <no-reply@alanadiniz.com>` (§6.3). `onboarding@resend.dev` canlıda kabul edilmez (yalnızca Resend hesap sahibine gönderir); sunucu bu durumda açıklayıcı bir hatayla başlamaz. |

   Eski bir kurulumdan kalan `BREVO_API_KEY` varsa silebilirsiniz; `RESEND_API_KEY` tanımlıyken zaten kullanılmaz.
   `NODE_ENV` ve `PORT` gerekmez (imaj `production` ile başlar, portu Railway verir).
6. **Deploy** → **Deployments → View logs**: `All migrations have been successfully applied`, `EasyHustle → … (production)` ve `E-posta: Resend ile gönderiliyor (gönderen: …)` satırlarını görmelisiniz. `UYARI: Canlı ortamda TRUST_PROXY kapalı` satırı görünüyorsa `TRUST_PROXY=true` ekleyin. Deploy `MAIL_FROM Resend deneme adresi … olamaz` hatasıyla duruyorsa `MAIL_FROM`'u doğrulanmış alan adınızdan bir adres yapın.
7. Kontrol: `https://<ad>.up.railway.app/api/health` → `{"status":"ok", … "database":"ok"}`.

> **E-posta sınırı:** `onboarding@resend.dev` yalnızca Resend hesabınızın sahibine gönderir (diğer alıcılara Resend 403 döner; uygulama "gönderilemedi" der). Herkese göndermek için alan adınızı §6.3'teki gibi Resend'de doğrulayın. Railway Trial/Hobby planları SMTP portlarını engellediğinden Gmail SMTP canlıda çalışmaz; Resend HTTPS kullandığı için etkilenmez.
>
> **Maliyet:** Railway deneme kredisiyle başlar; sonrasında kullanım bazlı ücretlidir (güncel fiyatlar Railway sitesinde). Servisi durdurmak için proje → Settings → **Delete / Remove**.

---

## 12. Temiz ortamdan demo kontrol listesi

- [ ] `node --version` → **v24.7** veya üstü
- [ ] Projeyi klonla / kopyala ve klasöre gir
- [ ] `npm install` (hatasız bitmeli; "Generated Prisma Client" satırı görünür)
- [ ] `.env.example` → `.env` kopyala
- [ ] *(İsteğe bağlı)* `.env` içine `RESEND_API_KEY` (ve doğrulanmış alan adın varsa `MAIL_FROM`) yaz
- [ ] `npm test` → tüm testler **pass**
- [ ] `npm run dev` → konsolda `http://localhost:3000` ve e-posta modu satırı
- [ ] Ayrı bir terminalde `npm run health` → `200 {"status":"ok", ... "database":"ok"}`
- [ ] Tarayıcıda http://localhost:3000 → giriş penceresi açılır
- [ ] Kayıt ol → "E-posta adresinizi doğrulayın" penceresi + sarı uyarı
- [ ] Doğrulama bağlantısını aç (konsoldan veya gelen kutusundan) → "E-posta adresiniz doğrulandı"
- [ ] Bir talebi analiz et → taslak oluştur → kaydet
- [ ] Çıkış yap → "Çıkış yaptınız."
- [ ] Yanlış şifreyle giriş → hata; doğru şifreyle giriş → "Hoş geldiniz", kayıtlı teklif yerinde
- [ ] `git status` → `.env` ve `data/` listede **yok**