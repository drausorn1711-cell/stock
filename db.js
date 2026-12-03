const { createClient } = require('@libsql/client');
const path = require('path');
const os = require('os');

// ตรวจสอบว่ารันบน Cloud/Serverless (Vercel, Netlify) หรือไม่
const isServerless = process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME;

// หากรันบน Cloud จะใช้ /tmp ซึ่งเป็นโฟลเดอร์เดียวที่อนุญาตให้เขียนไฟล์ได้
const defaultDbPath = isServerless ? path.join(os.tmpdir(), 'inventory.db') : path.join(__dirname, 'inventory.db');

// หากมีการตั้งค่า TURSO_DATABASE_URL จะต่อ Cloud SQLite อัตโนมัติ
const dbUrl = process.env.TURSO_DATABASE_URL || `file:${defaultDbPath}`;
const authToken = process.env.TURSO_AUTH_TOKEN || undefined;
const isPersistentDb = Boolean(process.env.TURSO_DATABASE_URL) || !isServerless;

const db = createClient({
    url: dbUrl,
    authToken: authToken
});

async function safeAlter(sql) {
    try {
        await db.execute(sql);
    } catch (e) {
        // column already exists
    }
}

async function initDb() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sku TEXT,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            size TEXT,
            price REAL DEFAULT 0,
            quantity INTEGER NOT NULL,
            minStock INTEGER NOT NULL,
            image TEXT
        )
    `);

    await db.execute(`
        CREATE TABLE IF NOT EXISTS logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            productName TEXT NOT NULL,
            type TEXT NOT NULL,
            amount INTEGER NOT NULL,
            note TEXT
        )
    `);

    // เพิ่มคอลัมน์ใหม่แบบปลอดภัย (ไม่ลบข้อมูลเดิม)
    await safeAlter("ALTER TABLE products ADD COLUMN size TEXT");
    await safeAlter("ALTER TABLE products ADD COLUMN team TEXT DEFAULT 'team1'");
    await safeAlter("ALTER TABLE products ADD COLUMN qrCode TEXT");
    await safeAlter("ALTER TABLE products ADD COLUMN updatedAt TEXT");

    await safeAlter("ALTER TABLE logs ADD COLUMN team TEXT DEFAULT 'team1'");
    await safeAlter("ALTER TABLE logs ADD COLUMN productId INTEGER");
    await safeAlter("ALTER TABLE logs ADD COLUMN qrCode TEXT");
    await safeAlter("ALTER TABLE logs ADD COLUMN changeAmount INTEGER DEFAULT 0");
    await safeAlter("ALTER TABLE logs ADD COLUMN beforeQty INTEGER");
    await safeAlter("ALTER TABLE logs ADD COLUMN afterQty INTEGER");
    await safeAlter("ALTER TABLE logs ADD COLUMN source TEXT DEFAULT 'ระบบ'");
    await safeAlter("ALTER TABLE logs ADD COLUMN undone INTEGER DEFAULT 0");

    // ตารางเก็บค่าตั้งค่าสแกน (เช่น โหมดรับเข้า/เบิกออก)
    await db.execute('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)');

    // เติมรหัส qrCode อัตโนมัติเฉพาะสินค้าเดิมที่ยังไม่มีรหัส (ข้อมูลเดิมอยู่ครบ 100%)
    const missingQrRes = await db.execute("SELECT id, team FROM products WHERE qrCode IS NULL OR TRIM(qrCode) = ''");
    if (missingQrRes.rows && missingQrRes.rows.length > 0) {
        const stmts = missingQrRes.rows.map((row) => {
            const prefix = row.team === 'team2' ? '8852' : '8851';
            const paddedId = String(row.id).padStart(9, '0');
            return {
                sql: "UPDATE products SET qrCode = ? WHERE id = ? AND (qrCode IS NULL OR TRIM(qrCode) = '')",
                args: [`${prefix}${paddedId}`, row.id]
            };
        });
        await db.batch(stmts, 'write');
    }
}

module.exports = { db, initDb, isPersistentDb };
