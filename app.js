const express = require('express');
const cors = require('cors');
const path = require('path');
const { db, initDb, isPersistentDb } = require('./db');

const app = express();

app.use(cors());
app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

let dbInitPromise = null;
async function ensureDb() {
    if (!dbInitPromise) {
        dbInitPromise = initDb().catch((err) => {
            dbInitPromise = null;
            throw err;
        });
    }
    return dbInitPromise;
}

function parseQrPayload(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) return { code: '', embeddedMode: null, embeddedAmount: null };

    if (/^https?:\/\//i.test(raw) || raw.includes('?qr=') || raw.includes('&qr=')) {
        try {
            const urlObj = new URL(raw.startsWith('http') ? raw : `https://local.test/${raw.replace(/^\//, '')}`);
            const code = (urlObj.searchParams.get('qr') || urlObj.searchParams.get('code') || '').trim();
            const mode = urlObj.searchParams.get('mode');
            const amt = parseInt(urlObj.searchParams.get('amount') || urlObj.searchParams.get('qty') || '', 10);
            if (code) {
                return {
                    code,
                    embeddedMode: mode === 'in' || mode === 'out' ? mode : null,
                    embeddedAmount: Number.isFinite(amt) && amt > 0 ? amt : null
                };
            }
        } catch (e) {}
    }

    if (raw.startsWith('{') && raw.endsWith('}')) {
        try {
            const obj = JSON.parse(raw);
            const code = String(obj.qr || obj.qrCode || obj.code || obj.sku || '').trim();
            if (code) {
                return {
                    code,
                    embeddedMode: obj.mode === 'in' || obj.mode === 'out' ? obj.mode : null,
                    embeddedAmount: Number(obj.amount) > 0 ? Number(obj.amount) : null
                };
            }
        } catch (e) {}
    }

    if (/^SM:/i.test(raw)) {
        return { code: raw.slice(3).trim(), embeddedMode: null, embeddedAmount: null };
    }

    return { code: raw, embeddedMode: null, embeddedAmount: null };
}

function generateAutoQrCode(team) {
    const prefix = team === 'team2' ? '8852' : '8851';
    const rand = Math.floor(100000000 + Math.random() * 899999999);
    return `${prefix}${rand}`;
}

function sortProductsThai(rows) {
    return (rows || []).sort((a, b) => {
        const nameA = (a && a.name) ? String(a.name).trim() : '';
        const nameB = (b && b.name) ? String(b.name).trim() : '';
        if (!nameA && nameB) return 1;
        if (nameA && !nameB) return -1;
        const comp = nameA.localeCompare(nameB, 'th');
        if (comp !== 0) return comp;
        const sizeA = (a && (a.size || a.sku)) ? String(a.size || a.sku).trim() : '';
        const sizeB = (b && (b.size || b.sku)) ? String(b.size || b.sku).trim() : '';
        return sizeA.localeCompare(sizeB, 'th', { numeric: true });
    });
}

async function getTeamVersion(team = 'team1') {
    const t = team === 'team2' ? 'team2' : 'team1';
    const result = await db.execute({
        sql: `
            SELECT
                (SELECT COUNT(*) FROM products WHERE COALESCE(team, 'team1') = ?) as count,
                (SELECT COALESCE(MAX(id), 0) FROM products WHERE COALESCE(team, 'team1') = ?) as max_id,
                (SELECT COALESCE(SUM(quantity), 0) FROM products WHERE COALESCE(team, 'team1') = ?) as total_qty,
                (SELECT COALESCE(MAX(id), 0) FROM logs WHERE COALESCE(team, 'team1') = ?) as log_id
        `,
        args: [t, t, t, t]
    });
    const row = result.rows[0] || {};
    return `${row.count || 0}_${row.max_id || 0}_${row.total_qty || 0}_${row.log_id || 0}`;
}

async function getScanPrefs(team = 'team1') {
    const t = team === 'team2' ? 'team2' : 'team1';
    try {
        const res = await db.execute({
            sql: 'SELECT value FROM app_meta WHERE key = ? LIMIT 1',
            args: [`scan_prefs_${t}`]
        });
        if (res.rows[0]?.value) {
            const parsed = JSON.parse(res.rows[0].value);
            return {
                scanMode: parsed.scanMode === 'out' ? 'out' : 'in',
                scanQty: Math.max(1, parseInt(parsed.scanQty, 10) || 1),
                seq: Number(parsed.seq) || 0
            };
        }
    } catch (e) {}
    return { scanMode: 'in', scanQty: 1, seq: 0 };
}

async function findProductByCode(code) {
    const clean = String(code || '').trim();
    if (!clean) return null;
    const pResult = await db.execute({
        sql: 'SELECT * FROM products WHERE LOWER(TRIM(COALESCE(qrCode, \'\'))) = LOWER(TRIM(?)) LIMIT 1',
        args: [clean]
    });
    if (pResult.rows[0]) return pResult.rows[0];

    if (/^\d{12,13}$/.test(clean)) {
        const alt = clean.length === 13 && clean.startsWith('0')
            ? clean.slice(1)
            : (clean.length === 12 ? `0${clean}` : '');
        if (alt) {
            const altRes = await db.execute({
                sql: 'SELECT * FROM products WHERE TRIM(COALESCE(qrCode, \'\')) = ? LIMIT 1',
                args: [alt]
            });
            if (altRes.rows[0]) return altRes.rows[0];
        }
    }
    return null;
}

const router = express.Router();

router.use(async (req, res, next) => {
    try {
        await ensureDb();
        next();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 0. เช็กเวอร์ชันข้อมูลแบบเรียลไทม์ + ซิงก์โหมดสแกน
router.get('/version', async (req, res) => {
    const team = req.query.team || 'team1';
    try {
        const [v, scanPrefs] = await Promise.all([getTeamVersion(team), getScanPrefs(team)]);
        res.json({ v, persistent: isPersistentDb, scanPrefs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 0.1 บันทึกโหมดและจำนวนสแกนต่อครั้งของทีม
router.post('/prefs', async (req, res) => {
    const team = req.body?.team === 'team2' ? 'team2' : 'team1';
    const scanMode = req.body?.scanMode === 'out' ? 'out' : 'in';
    const scanQty = Math.max(1, parseInt(req.body?.scanQty, 10) || 1);
    const scanPrefs = { scanMode, scanQty, seq: Date.now() };
    try {
        await db.execute({
            sql: 'INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)',
            args: [`scan_prefs_${team}`, JSON.stringify(scanPrefs)]
        });
        res.json({ success: true, scanPrefs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 1. ดึงรายการสินค้าทั้งหมด (แยกตามทีม หรือ all=1)
router.get('/products', async (req, res) => {
    const team = req.query.team || 'team1';
    const allTeams = req.query.all === '1';
    try {
        const [result, v] = await Promise.all([
            allTeams
                ? db.execute('SELECT * FROM products')
                : db.execute({
                    sql: "SELECT * FROM products WHERE COALESCE(team, 'team1') = ?",
                    args: [team]
                }),
            getTeamVersion(team)
        ]);
        res.set('Access-Control-Expose-Headers', 'X-Lab-Persistent, X-Lab-Version');
        res.set('X-Lab-Persistent', isPersistentDb ? '1' : '0');
        res.set('X-Lab-Version', v);
        res.json(sortProductsThai(result.rows));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. ค้นหาสินค้าด้วย QR / บาร์โค้ด
router.get('/lookup', async (req, res) => {
    const { code } = parseQrPayload(req.query.qr || req.query.code || '');
    if (!code) return res.status(400).json({ error: 'กรุณาระบุรหัสบาร์โค้ด / QR Code' });
    try {
        const product = await findProductByCode(code);
        if (!product) {
            return res.status(404).json({ found: false, qrCode: code, error: 'ไม่พบสินค้าที่มีรหัสนี้ในระบบ' });
        }
        res.json({ found: true, product, persistent: isPersistentDb });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. สแกนบาร์โค้ด / QR Code เพื่อรับเข้า / เบิกออก ทันที!
router.post('/scan', async (req, res) => {
    const { qrCode: rawQr, mode: reqMode, amount: reqAmount, source, note } = req.body || {};
    const parsed = parseQrPayload(rawQr);
    const code = parsed.code;

    if (!code) {
        return res.status(400).json({ error: 'ไม่พบรหัสบาร์โค้ด / QR Code ที่สแกนได้' });
    }

    const mode = (reqMode === 'in' || reqMode === 'out') ? reqMode : (parsed.embeddedMode || 'out');
    const amount = Math.max(1, parseInt(reqAmount || parsed.embeddedAmount || 1, 10) || 1);
    const change = mode === 'in' ? amount : -amount;
    const scanSource = source || 'สแกนบาร์โค้ด / QR';

    try {
        const product = await findProductByCode(code);
        if (!product) {
            return res.status(404).json({
                success: false,
                notFound: true,
                qrCode: code,
                mode,
                amount,
                persistent: isPersistentDb,
                error: `ไม่พบสินค้ารหัส "${code}" — สามารถเพิ่มเข้าคลังได้ทันที`
            });
        }

        const oldQty = Number(product.quantity) || 0;
        const newQty = oldQty + change;
        if (newQty < 0) {
            return res.status(400).json({
                success: false,
                insufficientStock: true,
                product,
                persistent: isPersistentDb,
                error: `สต็อก "${product.name}" ไม่พอเบิก (คงเหลือ ${oldQty} ชิ้น, ต้องการเบิก ${amount} ชิ้น)`
            });
        }

        const now = new Date().toLocaleString('th-TH');
        const typeStr = mode === 'in' ? 'รับเข้า (บาร์โค้ด)' : 'เบิกออก (บาร์โค้ด)';
        const team = product.team || 'team1';
        const logNote = note
            ? `${note} (${oldQty} → ${newQty})`
            : `สแกน ${product.qrCode} (${oldQty} → ${newQty})`;

        const batchRes = await db.batch([
            {
                sql: 'UPDATE products SET quantity = ?, updatedAt = ? WHERE id = ?',
                args: [newQty, now, product.id]
            },
            {
                sql: `INSERT INTO logs (date, productId, qrCode, productName, type, changeAmount, amount, beforeQty, afterQty, source, note, team, undone)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
                args: [now, product.id, product.qrCode, product.name, typeStr, change, amount, oldQty, newQty, scanSource, logNote, team]
            }
        ], 'write');

        const logId = Number(batchRes[1].lastInsertRowid) || null;
        const updatedProduct = { ...product, quantity: newQty, updatedAt: now };
        const v = await getTeamVersion(team);

        res.json({
            success: true,
            mode,
            amount,
            oldQuantity: oldQty,
            newQuantity: newQty,
            lowStock: newQty <= (Number(product.minStock) || 0),
            logId,
            log: {
                id: logId,
                date: now,
                productId: product.id,
                qrCode: product.qrCode,
                productName: product.name,
                type: typeStr,
                changeAmount: change,
                amount,
                beforeQty: oldQty,
                afterQty: newQty,
                source: scanSource,
                note: logNote,
                team,
                undone: 0
            },
            v,
            persistent: isPersistentDb,
            product: updatedProduct
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. ยกเลิกการสแกนล่าสุด (1-Tap Undo)
router.post('/undo/:logId', async (req, res) => {
    const logId = Number(req.params.logId);
    if (!logId) return res.status(400).json({ error: 'รหัสประวัติไม่ถูกต้อง' });

    try {
        const logRes = await db.execute({
            sql: 'SELECT * FROM logs WHERE id = ? LIMIT 1',
            args: [logId]
        });
        const log = logRes.rows[0];
        if (!log) return res.status(404).json({ error: 'ไม่พบรายการประวัติที่ต้องการยกเลิก' });
        if (Number(log.undone) === 1) return res.status(400).json({ error: 'รายการนี้ถูกยกเลิกไปแล้ว' });
        if (!log.productId || !Number(log.changeAmount)) {
            return res.status(400).json({ error: 'ไม่สามารถยกเลิกรายการประเภทนี้ได้' });
        }

        const pRes = await db.execute({
            sql: 'SELECT * FROM products WHERE id = ? LIMIT 1',
            args: [log.productId]
        });
        const product = pRes.rows[0];
        if (!product) return res.status(404).json({ error: 'ไม่พบสินค้าที่เกี่ยวข้อง' });

        const reverseChange = -Number(log.changeAmount);
        const oldQty = Number(product.quantity) || 0;
        const newQty = Math.max(0, oldQty + reverseChange);
        const now = new Date().toLocaleString('th-TH');

        await db.batch([
            {
                sql: 'UPDATE products SET quantity = ?, updatedAt = ? WHERE id = ?',
                args: [newQty, now, product.id]
            },
            {
                sql: 'UPDATE logs SET undone = 1 WHERE id = ?',
                args: [logId]
            },
            {
                sql: `INSERT INTO logs (date, productId, qrCode, productName, type, changeAmount, amount, beforeQty, afterQty, source, note, team, undone)
                      VALUES (?, ?, ?, ?, 'ยกเลิกสแกน', ?, ?, ?, ?, 'Undo', ?, ?, 1)`,
                args: [
                    now,
                    product.id,
                    product.qrCode,
                    product.name,
                    reverseChange,
                    Math.abs(reverseChange),
                    oldQty,
                    newQty,
                    `ย้อนกลับรายการ #${logId} (${oldQty} → ${newQty})`,
                    product.team || 'team1'
                ]
            }
        ], 'write');

        const v = await getTeamVersion(product.team || 'team1');
        res.json({
            success: true,
            product: { ...product, quantity: newQty, updatedAt: now },
            oldQuantity: oldQty,
            newQuantity: newQty,
            v,
            persistent: isPersistentDb
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 5. ดึงประวัติ Logs (แยกตามทีม)
router.get('/logs', async (req, res) => {
    const team = req.query.team || 'team1';
    const allTeams = req.query.all === '1';
    try {
        const result = allTeams
            ? await db.execute('SELECT * FROM logs ORDER BY id DESC LIMIT 100')
            : await db.execute({
                sql: "SELECT * FROM logs WHERE COALESCE(team, 'team1') = ? ORDER BY id DESC LIMIT 80",
                args: [team]
            });
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 6. เพิ่มสินค้าใหม่ (รองรับกำหนดรหัส qrCode หรือสร้างให้อัตโนมัติ)
router.post('/products', async (req, res) => {
    const { qrCode, sku, name, category, size, price, quantity, minStock, image, team, source } = req.body || {};
    const targetTeam = team === 'team2' ? 'team2' : 'team1';
    const cleanName = String(name || '').trim();
    if (!cleanName) return res.status(400).json({ error: 'กรุณาระบุชื่อสินค้า' });

    const parsedQr = parseQrPayload(qrCode);
    const finalQr = parsedQr.code || generateAutoQrCode(targetTeam);
    const qty = Math.max(0, parseInt(quantity, 10) || 0);
    const parsedMin = parseInt(minStock, 10);
    const min = (minStock === '' || minStock === null || minStock === undefined || Number.isNaN(parsedMin)) ? 5 : Math.max(0, parsedMin);
    const now = new Date().toLocaleString('th-TH');

    try {
        const dupRes = await db.execute({
            sql: "SELECT id, name FROM products WHERE LOWER(TRIM(COALESCE(qrCode, ''))) = LOWER(TRIM(?)) LIMIT 1",
            args: [finalQr]
        });
        if (dupRes.rows.length > 0) {
            return res.status(409).json({
                error: `รหัส "${finalQr}" ถูกใช้งานแล้วโดยสินค้า "${dupRes.rows[0].name}"`
            });
        }

        const results = await db.batch([
            {
                sql: `INSERT INTO products (qrCode, sku, name, category, size, price, quantity, minStock, image, team, updatedAt)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                args: [
                    finalQr,
                    sku || size || '',
                    cleanName,
                    category || 'น้ำพริก',
                    size || sku || '',
                    parseFloat(price) || 0,
                    qty,
                    min,
                    image || '',
                    targetTeam,
                    now
                ]
            },
            {
                sql: `INSERT INTO logs (date, productId, qrCode, productName, type, changeAmount, amount, beforeQty, afterQty, source, note, team, undone)
                      VALUES (?, NULL, ?, ?, 'เพิ่มสินค้าใหม่', ?, ?, 0, ?, ?, ?, ?, 0)`,
                args: [
                    now,
                    finalQr,
                    cleanName,
                    qty,
                    qty,
                    qty,
                    source || 'เพิ่มใหม่',
                    `รหัส: ${finalQr} | ขนาด: ${size || '-'}`,
                    targetTeam
                ]
            }
        ], 'write');

        const newId = Number(results[0].lastInsertRowid);
        const v = await getTeamVersion(targetTeam);
        res.json({
            success: true,
            id: newId,
            v,
            persistent: isPersistentDb,
            product: {
                id: newId,
                qrCode: finalQr,
                sku: sku || size || '',
                name: cleanName,
                category: category || 'น้ำพริก',
                size: size || sku || '',
                price: parseFloat(price) || 0,
                quantity: qty,
                minStock: min,
                image: image || '',
                team: targetTeam,
                updatedAt: now
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 7. แก้ไขข้อมูลสินค้า
router.put('/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    const { qrCode, name, category, size, quantity, minStock, image, team } = req.body || {};

    try {
        const existingRes = await db.execute({
            sql: 'SELECT * FROM products WHERE id = ? LIMIT 1',
            args: [id]
        });
        const existing = existingRes.rows[0];
        if (!existing) return res.status(404).json({ error: 'ไม่พบสินค้า' });

        const finalQr = parseQrPayload(qrCode).code || existing.qrCode || generateAutoQrCode(existing.team || 'team1');
        if (finalQr.toLowerCase() !== String(existing.qrCode || '').toLowerCase()) {
            const dup = await db.execute({
                sql: "SELECT id FROM products WHERE LOWER(TRIM(COALESCE(qrCode, ''))) = LOWER(TRIM(?)) AND id != ? LIMIT 1",
                args: [finalQr, id]
            });
            if (dup.rows.length > 0) {
                return res.status(409).json({ error: `รหัส "${finalQr}" ซ้ำกับสินค้าอื่น` });
            }
        }

        const newQty = Math.max(0, parseInt(quantity, 10) || 0);
        const parsedMin = parseInt(minStock, 10);
        const finalMin = (minStock === '' || minStock === null || minStock === undefined || Number.isNaN(parsedMin))
            ? (Number(existing.minStock) || 0)
            : Math.max(0, parsedMin);
        const now = new Date().toLocaleString('th-TH');
        const targetTeam = team || existing.team || 'team1';

        await db.batch([
            {
                sql: `UPDATE products
                      SET qrCode = ?, sku = ?, name = ?, category = ?, size = ?, quantity = ?, minStock = ?, image = ?, updatedAt = ?
                      WHERE id = ?`,
                args: [
                    finalQr,
                    size || '',
                    name || existing.name,
                    category || existing.category,
                    size || '',
                    newQty,
                    finalMin,
                    image !== undefined ? image : existing.image,
                    now,
                    id
                ]
            },
            {
                sql: `INSERT INTO logs (date, productId, qrCode, productName, type, changeAmount, amount, beforeQty, afterQty, source, note, team, undone)
                      VALUES (?, ?, ?, ?, 'แก้ไขข้อมูล', ?, ?, ?, ?, 'แก้ไข', ?, ?, 0)`,
                args: [
                    now,
                    id,
                    finalQr,
                    name || existing.name,
                    newQty - Number(existing.quantity),
                    newQty,
                    Number(existing.quantity),
                    newQty,
                    `รหัส: ${finalQr} | ขนาด: ${size || '-'}`,
                    targetTeam
                ]
            }
        ], 'write');

        const v = await getTeamVersion(targetTeam);
        res.json({ success: true, updated: 1, v });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 8. ปรับสต๊อกสินค้า (+1 / -1)
router.patch('/products/:id/stock', async (req, res) => {
    const id = Number(req.params.id);
    const change = parseInt(req.body?.changeAmount, 10);
    if (!change) return res.status(400).json({ error: 'จำนวนปรับสต็อกไม่ถูกต้อง' });

    try {
        const pResult = await db.execute({
            sql: 'SELECT id, qrCode, name, quantity, team FROM products WHERE id = ? LIMIT 1',
            args: [id]
        });
        const product = pResult.rows[0];
        if (!product) return res.status(404).json({ error: 'Product not found' });

        const oldQty = Number(product.quantity) || 0;
        const newQty = oldQty + change;
        if (newQty < 0) return res.status(400).json({ error: 'Stock cannot be negative' });

        const now = new Date().toLocaleString('th-TH');
        const typeStr = change > 0 ? 'รับเข้า' : 'เบิกออก';
        const team = (product && product.team) || 'team1';

        const batchRes = await db.batch([
            {
                sql: 'UPDATE products SET quantity = ?, updatedAt = ? WHERE id = ?',
                args: [newQty, now, id]
            },
            {
                sql: `INSERT INTO logs (date, productId, qrCode, productName, type, changeAmount, amount, beforeQty, afterQty, source, note, team, undone)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ปุ่มด่วน', ?, ?, 0)`,
                args: [
                    now,
                    id,
                    product.qrCode || '',
                    product.name,
                    typeStr,
                    change,
                    Math.abs(change),
                    oldQty,
                    newQty,
                    `ปรับสต็อก ${change > 0 ? '+' : ''}${change} (${oldQty} → ${newQty})`,
                    team
                ]
            }
        ], 'write');

        const v = await getTeamVersion(team);
        res.json({ success: true, quantity: newQty, logId: Number(batchRes[1].lastInsertRowid) || null, v });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 9. ลบสินค้า
router.delete('/products/:id', async (req, res) => {
    const id = Number(req.params.id);
    try {
        await db.execute({
            sql: 'DELETE FROM products WHERE id = ?',
            args: [id]
        });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Mount routes across all path variations
app.use('/api', router);
app.use('/.netlify/functions/api', router);

// เสิร์ฟหน้าเว็บและ Static files
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

module.exports = { app, initDb };
