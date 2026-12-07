// SQLite tek bağlantı: açık bir işlem (interactive transaction) sırasında gelen başka bir sorgu o işlemin içine düşmemeli.
// Aksi halde işlem geri alındığında (rollback), işlemle ilgisi olmayan yazma da sessizce kaybolur.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers/db.js';

let testDb;
let db;
before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
});
after(() => testDb?.cleanup());

const user = (tag) => ({ email: `${tag}@ornek.com`, username: tag, passwordHash: 'x' });

test('geri alınan işlem sırasında yapılan bağımsız yazma kaybolmaz; işlem kendi yazdığını geri alır', async () => {
  let entered;
  const inside = new Promise((r) => (entered = r));
  const tx = db
    .$transaction(async (t) => {
      await t.user.create({ data: user('islem-ici') });
      entered();
      await new Promise((r) => setTimeout(r, 50)); // işlem açıkken başka bir istek gelir
      throw new Error('geri al');
    })
    .catch((e) => e.message);

  await inside;
  await db.user.create({ data: user('bagimsiz') }); // işlemle ilgisi yok
  assert.equal(await tx, 'geri al');

  assert.equal(await db.user.count({ where: { email: 'bagimsiz@ornek.com' } }), 1, 'bağımsız yazma korunur');
  assert.equal(await db.user.count({ where: { email: 'islem-ici@ornek.com' } }), 0, 'işlemin yazdığı geri alınır');
});

test('işlemler ve bağımsız sorgular birbirini kilitlemeden sırayla tamamlanır', async () => {
  const jobs = [];
  for (let i = 0; i < 5; i++) {
    jobs.push(db.$transaction(async (t) => t.user.create({ data: user(`tx${i}`) })));
    jobs.push(db.user.create({ data: user(`q${i}`) }));
  }
  await Promise.all(jobs);
  assert.equal(await db.user.count({ where: { OR: [{ email: { startsWith: 'tx' } }, { email: { startsWith: 'q' } }] } }), 10);
});
