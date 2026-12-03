// "company_profile" migration'ının veri aktarımı: eski company_settings kayıtları kaybolmadan
// companies + company_members (owner) tablolarına taşınır; eski tablo yedek olarak kalır.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const migrationsDir = path.join(process.cwd(), 'prisma', 'migrations');
const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const sql = (name) => readFileSync(path.join(migrationsDir, name, 'migration.sql'), 'utf8');
const initDir = dirs.find((d) => d.endsWith('_init'));
const companyDir = dirs.find((d) => d.endsWith('_company_profile'));

test('eski firma ayarları firmalara aktarılır, ayarı olmayan kullanıcıya firma oluşturulmaz', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(sql(initDir));

  const insertUser = db.prepare(`INSERT INTO users (id, username, email, passwordHash, updatedAt) VALUES (?, ?, ?, 'x', CURRENT_TIMESTAMP)`);
  insertUser.run('u1', 'Ayşe', 'ayse@ornek.com');
  insertUser.run('u2', 'Mehmet', 'mehmet@ornek.com');
  insertUser.run('u3', 'Ayarsız', 'yok@ornek.com');
  const insertSettings = db.prepare(
    `INSERT INTO company_settings (userId, companyName, contactName, email, phone, validityDays, defaultPaymentTerms, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-11-01 10:00:00')`,
  );
  insertSettings.run('u1', 'Anadolu Tekstil', 'Satış Ekibi', 'export@anadolu.example', '+90 212', 30, '%30 peşin');
  insertSettings.run('u2', 'Ege Ambalaj', 'Mehmet', '', '', 15, '');

  db.exec(sql(companyDir));

  const companies = db.prepare('SELECT c.*, m.userId, m.role FROM companies c JOIN company_members m ON m.companyId = c.id ORDER BY m.userId').all();
  assert.equal(companies.length, 2);
  const [a, b] = companies;

  assert.equal(a.userId, 'u1');
  assert.equal(a.role, 'owner');
  assert.equal(a.name, 'Anadolu Tekstil');
  assert.equal(a.contactName, 'Satış Ekibi');
  assert.equal(a.email, 'export@anadolu.example');
  assert.equal(a.validityDays, 30);
  assert.deepEqual(JSON.parse(a.salesTerms), { paymentTerms: '%30 peşin' });
  assert.equal(a.updatedAt, '2026-11-01 10:00:00');
  assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'UUID v4 biçimi');

  assert.equal(b.userId, 'u2');
  assert.equal(b.email, null, 'boş metin null olur');
  assert.equal(b.phone, null);
  assert.equal(b.salesTerms, null);
  assert.equal(b.validityDays, 15);
  assert.notEqual(a.id, b.id);

  assert.equal(db.prepare(`SELECT COUNT(*) n FROM company_members WHERE userId = 'u3'`).get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM company_settings').get().n, 2, 'eski tablo korunur');
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name = '_company_settings_migration'`).get().n, 0, 'geçici tablo silinir');
  db.close();
});
