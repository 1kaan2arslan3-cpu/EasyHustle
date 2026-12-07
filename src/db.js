// Veritabanı bağlantısı (Prisma). Adaptör, DATABASE_URL'e göre seçilir:
//   file:...          → SQLite (@prisma/adapter-better-sqlite3)
//   postgresql://...  → PostgreSQL (@prisma/adapter-pg — geçişte kurulur, bkz. prisma/schema.prisma)
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from './generated/prisma/client.ts';
import { sqliteFilePath } from './database-url.js';

/** @typedef {InstanceType<typeof PrismaClient>} Db */

/**
 * SQLite tek bağlantıyla çalışır. Adaptör işlemleri (transaction) birbirine karşı kilitler ama işlem açıkken gelen
 * DİĞER sorgular aynı bağlantıda o işlemin içinde çalışır: işlem geri alınırsa (rollback) onların yazdıkları da
 * sessizce kaybolur (ör. e-posta işlenirken başka bir kullanıcının kaydettiği ürün). Bu sarmalayıcı, işlem dışındaki
 * sorguları açık / sıradaki işlemler bitene kadar bekletir. İşlem içindeki sorgular işlem nesnesinden geçer, beklemez.
 * @template {{ connect: () => Promise<any> }} F
 * @param {F} factory
 * @returns {F}
 */
export function isolateTransactions(factory) {
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter = await connect();
    let idle = Promise.resolve(); // açık ve sıradaki tüm işlemler bitince çözülür
    const outside = (fn) => async (query) => {
      for (let cur = idle; ; cur = idle) {
        await cur;
        if (cur === idle) break; // beklerken yeni işlem başladıysa onu da bekle
      }
      return fn(query);
    };
    adapter.queryRaw = outside(adapter.queryRaw.bind(adapter));
    adapter.executeRaw = outside(adapter.executeRaw.bind(adapter));

    const start = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (isolationLevel) => {
      let done;
      const finished = new Promise((r) => (done = r));
      const prev = idle;
      idle = prev.then(() => finished);
      let tx;
      try {
        tx = await start(isolationLevel);
      } catch (err) {
        done();
        throw err;
      }
      for (const end of ['commit', 'rollback']) {
        const fn = tx[end].bind(tx);
        tx[end] = async () => {
          try {
            return await fn();
          } finally {
            done();
          }
        };
      }
      return tx;
    };
    return adapter;
  };
  return factory;
}

async function createAdapter(url) {
  const file = sqliteFilePath(url);
  if (file !== null) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    const { PrismaBetterSqlite3 } = await import('@prisma/adapter-better-sqlite3');
    return isolateTransactions(new PrismaBetterSqlite3({ url }));
  }
  if (/^postgres(ql)?:\/\//i.test(url)) {
    let mod;
    try {
      mod = await import('@prisma/adapter-pg');
    } catch {
      throw new Error('PostgreSQL için adaptör kurulu değil: npm install @prisma/adapter-pg pg');
    }
    return new mod.PrismaPg({ connectionString: url });
  }
  throw new Error('DATABASE_URL "file:" (SQLite) veya "postgresql://" ile başlamalı.');
}

/** @param {string} url  resolveDatabaseUrl() ile normalleştirilmiş adres */
export async function createDb(url) {
  return new PrismaClient({ adapter: await createAdapter(url) });
}

/**
 * Bağlanır ve şemanın kurulu olduğunu doğrular. Geçici hatalarda birkaç kez yeniden dener
 * (ör. PostgreSQL sunucusu henüz ayağa kalkmamışsa).
 * @param {Db} db
 */
export async function connectDb(db, { retries = 5, delayMs = 1000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.$connect();
      await db.$queryRaw`SELECT 1`;
      break;
    } catch (err) {
      if (attempt >= retries) throw new Error(`Veritabanına bağlanılamadı: ${err.message}`);
      console.warn(`[veritabanı] Bağlantı denemesi ${attempt}/${retries} başarısız, tekrar deneniyor…`);
      await new Promise((r) => setTimeout(r, delayMs * attempt));
    }
  }
  try {
    await db.user.findFirst({ select: { id: true } });
  } catch (err) {
    if (err?.code === 'P2021') {
      throw new Error('Veritabanı tabloları oluşturulmamış. Önce çalıştırın: npm run db:deploy');
    }
    throw err;
  }
}

/** Sağlık kontrolü için hafif sorgu. @param {Db} db */
export async function pingDb(db) {
  await db.$queryRaw`SELECT 1`;
}
