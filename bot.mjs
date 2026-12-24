/**
 * بوت «ربح» — مشغّل GitHub Actions
 *
 * بيشتغل بـ long polling على تليجرام، بيحفظ الحالة في قاعدة SQLite
 * مشفّرة (AES-256-GCM) في data/rabh.db.enc عشان تتعمّد في الريبو.
 *
 * المتغيرات:
 *   BOT_TOKEN           توكن البوت من BotFather (GitHub Secret)
 *   ADMIN_IDS           أرقام الأدمن في تليجرام، بفاصلة
 *   STATE_KEY           مفتاح تشفير الحالة (GitHub Secret) — لازم يفضل ثابت
 *   RUN_MINUTES         مدة الجلسة بالدقايق (افتراضي 340)
 *   CHECKPOINT_MINUTES  كل قد إيه نحفظ نسخة مشفّرة (افتراضي 15، 0 = في الآخر بس)
 *   RUN_ONCE=1          يعالج دفعة تحديثات واحدة ويقف (للاختبار)
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { handleUpdate } from './worker.js';

const TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_IDS = (process.env.ADMIN_IDS || '').trim();
const STATE_KEY = (process.env.STATE_KEY || '').trim();
const RUN_MINUTES = Number(process.env.RUN_MINUTES || 340);
const CHECKPOINT_MINUTES = Number(process.env.CHECKPOINT_MINUTES ?? 15);
const RUN_ONCE = process.env.RUN_ONCE === '1';
const DATA_DIR = process.env.DATA_DIR || 'data';
const DB_PATH = path.join(DATA_DIR, 'rabh.db');
const ENC_PATH = path.join(DATA_DIR, 'rabh.db.enc');

if (!TOKEN) { console.error('ناقص BOT_TOKEN'); process.exit(1); }
if (!STATE_KEY || STATE_KEY.length < 16) {
  console.error('ناقص STATE_KEY (لازم ١٦ حرف على الأقل، ويفضل ٤٠ حرف عشوائي)');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ================= تشفير الحالة ================= */

const key = crypto.createHash('sha256').update(STATE_KEY).digest();

function encryptState() {
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) {}
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(fs.readFileSync(DB_PATH)), c.final()]);
  const out = Buffer.concat([Buffer.from('RBH1'), iv, c.getAuthTag(), ct]);
  const tmp = ENC_PATH + '.tmp';
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, ENC_PATH);          // كتابة ذرّية: مفيش ملف نص-نص
  return out.length;
}

function decryptState() {
  const b = fs.readFileSync(ENC_PATH);
  if (b.subarray(0, 4).toString() !== 'RBH1') throw new Error('ملف الحالة مش بصيغة «ربح»');
  const iv = b.subarray(4, 16);
  const tag = b.subarray(16, 32);
  const ct = b.subarray(32);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(ct), d.final()]);   // لو المفتاح غلط بيرمي هنا
  fs.writeFileSync(DB_PATH, plain);
}

if (fs.existsSync(ENC_PATH)) {
  try {
    decryptState();
    console.log('تم فك تشفير الحالة ✅');
  } catch (e) {
    console.error('❌ مقدرتش أفك تشفير الحالة:', e.message);
    console.error('يعني STATE_KEY اتغير أو الملف بايظ. مش هبدأ بقاعدة فاضية عشان مفيش بيانات تضيع.');
    process.exit(1);
  }
} else {
  console.log('أول تشغيل — قاعدة بيانات جديدة');
}

/* ================= طبقة توافق D1 → node:sqlite ================= */

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');

const DB = {
  prepare(sql) {
    let args = [];
    return {
      bind(...a) { args = a; return this; },
      async first() { const r = db.prepare(sql).get(...args); return r ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async run() {
        const r = db.prepare(sql).run(...args);
        return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
      }
    };
  },
  async exec(sql) { db.exec(sql); return { count: 1 }; }
};

const env = { BOT_TOKEN: TOKEN, ADMIN_IDS, SETUP_KEY: STATE_KEY.slice(0, 24), DB };

db.exec('CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)');
const getMeta = (k) => { const r = db.prepare('SELECT v FROM bot_meta WHERE k=?').get(k); return r ? r.v : null; };
const setMeta = (k, v) => db.prepare('INSERT INTO bot_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));

/* ================= الحلقة ================= */

const API = `https://api.telegram.org/bot${TOKEN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + RUN_MINUTES * 60 * 1000;
let stopping = false;

function checkpoint(reason) {
  try {
    const n = encryptState();
    console.log(`💾 حفظ الحالة (${reason}) — ${(n / 1024).toFixed(1)} كيلوبايت`);
    return true;
  } catch (e) {
    console.error('⚠️ فشل حفظ الحالة:', e.message);
    return false;
  }
}

function shutdown(sig) {
  console.log(`استلمت ${sig} — بقفل بشكل مرتب`);
  stopping = true;
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

let offset = Number(getMeta('offset') || 0);
console.log(`بوت «ربح» بدأ — offset=${offset} — هشتغل ${RUN_MINUTES} دقيقة`);
if (!ADMIN_IDS) console.log('⚠️ مفيش ADMIN_IDS — لوحة الإدارة هتكون مقفولة');

try {
  await fetch(`${API}/deleteWebhook?drop_pending_updates=false`).catch(() => {});
} catch (e) {}

let lastCheckpoint = Date.now();
let errors = 0;
let handled = 0;

while (!stopping && (RUN_ONCE || Date.now() < deadline)) {
  let data;
  try {
    const tmo = RUN_ONCE ? 0 : 50;
    const res = await fetch(
      `${API}/getUpdates?timeout=${tmo}&offset=${offset}&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`
    );
    data = await res.json();
  } catch (e) {
    errors++;
    console.error('مشكلة اتصال:', e.message);
    await sleep(Math.min(30000, 2000 * errors));
    continue;
  }

  if (!data || !data.ok) {
    const desc = String((data && data.description) || '');
    console.error('تليجرام رفض الطلب:', desc || JSON.stringify(data));
    if (desc.includes('409') || desc.includes('terminated by other')) {
      console.error('في نسخة تانية شغالة بنفس التوكن. هقفل عشان مفيش تعارض.');
      break;
    }
    if (desc.includes('401')) { console.error('❌ التوكن غلط أو اتلغى'); process.exit(1); }
    await sleep(5000);
    if (RUN_ONCE) break;
    continue;
  }
  errors = 0;

  const updates = data.result || [];
  for (const update of updates) {
    if (stopping) break;
    offset = update.update_id + 1;
    setMeta('offset', offset);
    try {
      await handleUpdate(env, update);
      handled++;
    } catch (e) {
      console.error('خطأ في تحديث', update.update_id, ':', e && e.stack ? e.stack : e);
    }
  }

  if (RUN_ONCE) break;

  if (CHECKPOINT_MINUTES > 0 && Date.now() - lastCheckpoint > CHECKPOINT_MINUTES * 60000) {
    checkpoint('دوري');
    lastCheckpoint = Date.now();
  }
}

checkpoint('آخر الجلسة');
try { db.close(); } catch (e) {}
console.log(`خلصت — عالجت ${handled} تحديث. offset=${offset}`);
process.exit(0);
