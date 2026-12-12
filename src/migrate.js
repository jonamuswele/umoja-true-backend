import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dbPath = path.resolve(__dirname, '../umoja.sqlite');
const schemaPath = path.resolve(__dirname, '../schema.sql');
const seedPath = path.resolve(__dirname, '../seed.sql');

console.log('🔄 Re-initializing clean production Umoja Terra database...');

try {
  // Remove existing sqlite db and wal files if they exist to start completely clean for production
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
  if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schemaSql);

  const seedSql = fs.readFileSync(seedPath, 'utf8');
  db.exec(seedSql);

  console.log('✅ Clean database successfully initialized in backend/umoja.sqlite!');
  console.log('📊 Verified status:');
  const userCount = db.prepare('SELECT count(*) as c FROM users').get().c;
  const listingCount = db.prepare('SELECT count(*) as c FROM listings').get().c;
  const serviceCount = db.prepare('SELECT count(*) as c FROM services').get().c;
  const activeServiceCount = db.prepare("SELECT count(*) as c FROM services WHERE status = 'active'").get().c;
  console.log(`   - Users: ${userCount} (First registered user will become Super Admin)`);
  console.log(`   - Listings: ${listingCount} (Clean slate, zero dummy plots/apartments)`);
  console.log(`   - Services/Products: ${serviceCount} total (${activeServiceCount} active, ${serviceCount - activeServiceCount} disabled/OFF by default)`);

  db.close();
} catch (error) {
  console.error('❌ Database migration failed:', error);
  process.exit(1);
}
