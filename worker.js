/**
 * بوت «ربح» — تليجرام
 * Cloudflare Worker + D1  |  v1.0.0
 *
 * كل حاجة في ملف واحد: الويبهوك، قاعدة البيانات، أزرار عربية، وتصدير Excel.
 */

const VERSION = '1.0.0';

/* ================= أدوات عامة ================= */

const nowSec = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// علامة اتجاه مخفية عشان الأرقام والأسماء تظهر صح جوه النص العربي
const LRM = '\u200E';
const ltr = (s) => LRM + String(s == null ? '' : s) + LRM;

const money = (n) => {
  const v = Math.round(Number(n || 0) * 100) / 100;
  const s = Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, '');
  return s + ' جنيه';
};

// توقيت مصر = UTC+2
const dateAr = (ts) => {
  if (!ts) return '';
  const d = new Date((Number(ts) + 2 * 3600) * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return LRM + `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` + LRM;
};

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/* ================= قاعدة البيانات ================= */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  uname      TEXT,
  name       TEXT,
  status     TEXT NOT NULL DEFAULT 'active',
  ref_by     INTEGER,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER,
  state      TEXT,
  tmp        TEXT,
  review_why TEXT
);
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  inviter_id INTEGER NOT NULL,
  invited_id INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS withdrawals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  amount     REAL NOT NULL,
  phone      TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by INTEGER
);
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites(inviter_id);
CREATE INDEX IF NOT EXISTS idx_wd_status ON withdrawals(status);
`;

let SCHEMA_READY = false;
async function ensureSchema(env) {
  if (SCHEMA_READY) return;
  await env.DB.exec(SCHEMA_SQL);
  SCHEMA_READY = true;
}

async function q1(env, sql, ...args) {
  return await env.DB.prepare(sql).bind(...args).first();
}
async function qAll(env, sql, ...args) {
  const res = await env.DB.prepare(sql).bind(...args).all();
  return (res && res.results) || [];
}
async function qRun(env, sql, ...args) {
  return await env.DB.prepare(sql).bind(...args).run();
}

const DEFAULTS = {
  per_invite: '0.5',      // جنيه لكل دعوة ناجحة (١ لكل دعوتين)
  min_withdraw: '10',     // أقل مبلغ سحب
  bot_username: ''        // يتسجل تلقائيًا من getMe
};

async function getSetting(env, key) {
  const row = await q1(env, 'SELECT v FROM settings WHERE k = ?', key);
  return row && row.v != null ? row.v : DEFAULTS[key];
}
async function setSetting(env, key, value) {
  await qRun(env, 'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, String(value));
}

/* ================= تليجرام ================= */

async function api(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  try {
    return await res.json();
  } catch (e) {
    return { ok: false, description: 'bad json' };
  }
}

const send = (env, chat_id, text, extra = {}) =>
  api(env, 'sendMessage', Object.assign({
    chat_id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  }, extra));

const editMsg = (env, chat_id, message_id, text, extra = {}) =>
  api(env, 'editMessageText', Object.assign({
    chat_id,
    message_id,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  }, extra));

const answerCb = (env, id, text) =>
  api(env, 'answerCallbackQuery', text ? { callback_query_id: id, text } : { callback_query_id: id });

/* ================= لوحة الأزرار ================= */

const KB_USER = {
  keyboard: [
    [{ text: '💰 رصيدي' }, { text: '👥 دعواتي' }],
    [{ text: '🔗 لينك الدعوة' }, { text: '🏧 سحب' }],
    [{ text: '❓ مساعدة' }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

const KB_ADMIN = {
  keyboard: [
    [{ text: '💰 رصيدي' }, { text: '👥 دعواتي' }],
    [{ text: '🔗 لينك الدعوة' }, { text: '🏧 سحب' }],
    [{ text: '❓ مساعدة' }, { text: '🛠 الإدارة' }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

const adminMenuKb = () => ({
  inline_keyboard: [
    [{ text: '📊 إحصائيات', callback_data: 'ad:stats' }, { text: '👥 الأعضاء', callback_data: 'ad:u:1' }],
    [{ text: '⏳ المراجعة', callback_data: 'ad:rv:1' }, { text: '💸 طلبات السحب', callback_data: 'ad:wd:1' }],
    [{ text: '📊 ملف Excel', callback_data: 'ad:xls' }, { text: '⚙️ الإعدادات', callback_data: 'ad:set' }]
  ]
});

/* ================= صلاحيات الأدمن ================= */

function adminIds(env) {
  return String(env.ADMIN_IDS || '')
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}
function isAdmin(env, userId) {
  return adminIds(env).includes(String(userId));
}

/* ================= حالة الحساب ================= */

async function userStats(env, uid) {
  const per = Number(await getSetting(env, 'per_invite')) || 0.5;
  const active = await q1(
    env,
    `SELECT COUNT(*) AS n FROM invites i
       JOIN users u ON u.id = i.invited_id
      WHERE i.inviter_id = ? AND u.status = 'active'`,
    uid
  );
  const total = await q1(env, 'SELECT COUNT(*) AS n FROM invites WHERE inviter_id = ?', uid);
  const spent = await q1(
    env,
    `SELECT COALESCE(SUM(amount), 0) AS s FROM withdrawals
      WHERE user_id = ? AND status IN ('pending', 'approved')`,
    uid
  );
  const earned = r2((active ? active.n : 0) * per);
  const avail = Math.max(0, r2(earned - (spent ? spent.s : 0)));
  return {
    invites: total ? total.n : 0,
    activeInvites: active ? active.n : 0,
    earned,
    spent: spent ? spent.s : 0,
    avail,
    per
  };
}

async function inviteLink(env, uid) {
  let uname = await getSetting(env, 'bot_username');
  if (!uname) {
    const me = await api(env, 'getMe', {});
    if (me && me.ok && me.result && me.result.username) {
      uname = me.result.username;
      await setSetting(env, 'bot_username', uname);
    }
  }
  return `https://t.me/${uname || 'YOUR_BOT'}?start=ref_${uid}`;
}

/* ================= نصوص البوت ================= */

const TXT = {
  welcome: (link, s, per) => `أهلاً بيك في <b>ربح</b> 💸
هنا بتجمع فلوس من الدعوات: كل حد جديد يدخل من لينكك، رصيدك يزيد.

🎁 كل دعوة = ${per}
🏧 السحب على فودافون كاش من ١٠ جنيه

🔗 لينك الدعوة بتاعك:
${link}

💰 رصيدك: ${money(s.avail)}
👥 دعواتك: ${s.activeInvites}

ابعت اللينك لأصحابك وابدأ تكسب 👇`,

  backAgain: (link, s) => `أهلاً بيك تاني 👋

💰 رصيدك: ${money(s.avail)}
👥 دعواتك: ${s.activeInvites}
🔗 لينكك: ${link}`,

  referred: (name, per) => `أهلاً بيك في <b>ربح</b> 💸
انت دخلت من دعوة <b>${esc(name)}</b>.

ابدأ انت كمان: ابعت لينكك لأصحابك وكل دعوة بـ${per}.`,

  balance: (s, min) => {
    const need = Math.max(0, r2(min - s.avail));
    let tail;
    if (s.avail >= min) {
      tail = 'تقدر تسحب دلوقتي 👇';
    } else {
      const invitesNeeded = Math.ceil(need / (s.per || 0.5));
      tail = `فاضل ${money(need)} (حوالي ${invitesNeeded} دعوة) وتقدر تسحب.`;
    }
    return `💰 <b>رصيدك</b>

المتاح للسحب: <b>${money(s.avail)}</b>
إجمالي اللي كسبته: ${money(s.earned)}
اتسحب قبل كده: ${money(s.spent)}

👥 دعواتك الناجحة: ${s.activeInvites}
🎁 كل دعوة = ${money(s.per)}

${tail}`;
  },

  invites: (s, link, pending) => `👥 <b>دعواتك</b>

اللي دخلوا من لينكك: ${s.invites}
محسوبة في الرصيد: ${s.activeInvites}${pending ? `\n⏳ لسه في المراجعة: ${pending}` : ''}

🔗 لينكك:
${link}

كل ما حد يدخل من اللينك ده، رصيدك يزيد ${money(s.per)}.`,

  help: (per, min) => `<b>بوت ربح</b> — ازاي تكسب 💸

1️⃣ ابعت لينك الدعوة بتاعك لأصحابك.
2️⃣ كل حد جديد يفتح البوت من لينكك = دعوة ليك.
3️⃣ كل دعوة = ${money(per)}.
4️⃣ لما رصيدك يوصل ${money(min)} تقدر تسحب على فودافون كاش.

الأزرار:
💰 رصيدي — تشوف فلوسك
👥 دعواتي — كل اللي دخلوا من لينكك
🔗 لينك الدعوة — اللينك بتاعك
🏧 سحب — تطلب تحويل
❓ مساعدة — الرسالة دي

الرصيد بيتراجع ويتحول يدويًا في خلال ٢٤ ساعة.`,

  withdrawAsk: (avail, min) => `🏧 <b>سحب</b>

المتاح: ${money(avail)}
الحد الأدنى: ${money(min)}

اكتب المبلغ اللي عايز تسحبه بالجنيه (مثال: ${min})`,

  withdrawLow: (avail, min, per) => `لسه معندكش الحد الأدنى 😅

المتاح: ${money(avail)}
المطلوب: ${money(min)}
فاضل ${money(r2(min - avail))} — يعني حوالي ${Math.ceil(r2(min - avail) / (per || 0.5))} دعوة.

ابعت لينكك لناس أكتر وارجع تاني 💪`,

  withdrawPhone: (amount) => `تمام، <b>${money(amount)}</b> ✅

ابعت رقم فودافون كاش اللي عايز تستلم عليه.
(١١ رقم، يبدأ بـ 010 أو 011 أو 012 أو 015)`,

  withdrawDone: (id, amount, phone) => `✅ <b>تم تسجيل طلب سحب #${id}</b>

💰 المبلغ: ${money(amount)}
📱 الرقم: ${ltr(phone)}
📌 الحالة: قيد المراجعة

هيتراجع ويتحول في خلال ٢٤ ساعة، وهنبعتلك هنا أول ما يتم.`,

  reviewPending: () => `⏳ حسابك لسه في المراجعة.

ده بيحصل لأول مرة بس للتأكد إن الحسابات حقيقية. هنبلغك هنا أول ما يتفعل، وبعدها كل حاجة تشتغل عادي.`,

  blocked: () => `🚫 حسابك موقوف. لو ده غلط، كلم الدعم.`,

  notPrivate: () => `البوت ده بيشتغل في المحادثة الخاصة بس. افتحه من هنا: @{bot}`,

  unknown: () => `مش فاهم الرسالة دي 🤔

اختار من الأزرار اللي تحت 👇 أو ابعت /مساعدة`
};

/* ================= التسجيل والدعوات ================= */

function displayName(from) {
  const n = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return n || (from.username ? '@' + from.username : 'مستخدم');
}

async function reviewReason(env, from, refBy, name) {
  const t = nowSec();
  // ٣ دعوات أو أكتر من نفس الشخص في ١٥ دقيقة
  if (refBy) {
    const r = await q1(env, 'SELECT COUNT(*) AS n FROM users WHERE ref_by = ? AND created_at > ?', refBy, t - 900);
    if (r && r.n >= 3) return 'دعوات كتيرة من نفس الشخص في وقت قصير';
  }
  // نفس الاسم موجود قبل كده
  const same = await q1(env, "SELECT COUNT(*) AS n FROM users WHERE lower(COALESCE(name, '')) = lower(?) AND id <> ?", name, from.id);
  if (same && same.n >= 1) return 'فيه حساب بنفس الاسم';
  // ٥ تسجيلات في نفس الدقيقة
  const burst = await q1(env, 'SELECT COUNT(*) AS n FROM users WHERE created_at > ?', t - 60);
  if (burst && burst.n >= 5) return 'تسجيلات كتيرة في نفس الدقيقة';
  return null;
}

async function registerUser(env, from, refByRaw) {
  const t = nowSec();
  const name = displayName(from);
  let refBy = null;
  if (refByRaw) {
    const n = Number(String(refByRaw).replace(/^ref_/, ''));
    if (Number.isFinite(n) && n > 0 && n !== from.id) {
      const inviter = await q1(env, 'SELECT id FROM users WHERE id = ?', n);
      if (inviter) refBy = n;
    }
  }
  const why = await reviewReason(env, from, refBy, name);
  const status = why ? 'review' : 'active';

  await qRun(
    env,
    `INSERT INTO users (id, uname, name, status, ref_by, created_at, last_seen, review_why)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    from.id, from.username || null, name, status, refBy, t, t, why
  );

  if (refBy) {
    await qRun(env, 'INSERT INTO invites (inviter_id, invited_id, created_at) VALUES (?, ?, ?) ON CONFLICT(invited_id) DO NOTHING', refBy, from.id, t);
    await notifyInviter(env, refBy, name, status === 'review');
  }
  return await q1(env, 'SELECT * FROM users WHERE id = ?', from.id);
}

async function notifyInviter(env, inviterId, invitedName, inReview) {
  try {
    const s = await userStats(env, inviterId);
    let extra = '';
    if (inReview) {
      extra = '\n⏳ الحساب الجديد في المراجعة، والرصيد هيتحسب بعد الموافقة.';
    } else if (s.activeInvites % 2 === 0) {
      extra = `\n🎉 كسبت ${money(s.per)} كمان!`;
    }
    await send(env, inviterId,
      `🎉 حد جديد دخل من لينكك: <b>${esc(invitedName)}</b>\n\n👥 دعواتك: ${s.activeInvites}\n💰 رصيدك: ${money(s.avail)}${extra}`,
      { reply_markup: KB_USER }
    );
  } catch (e) { /* المستخدم ممكن يكون حاظر البوت */ }
}

/* ================= أوامر المستخدم ================= */

const CMDS = {
  start: ['/start', 'start', 'ابدأ', 'ابدا'],
  balance: ['/balance', '/رصيدي', 'رصيدي', '💰 رصيدي', '/رصيد', 'رصيد'],
  invites: ['/invites', '/دعواتي', 'دعواتي', '👥 دعواتي', '/دعوات'],
  link: ['/link', '/لينكي', 'لينكي', '🔗 لينك الدعوة', 'لينك الدعوة', '/لينك'],
  withdraw: ['/withdraw', '/سحب', 'سحب', '🏧 سحب'],
  help: ['/help', '/مساعدة', 'مساعدة', '❓ مساعدة', '/مساعده'],
  id: ['/id'],
  admin: ['/admin', '/ادمن', 'ادمن', '🛠 الإدارة', '/أدمن'],
  excel: ['/excel', '/اكسل', 'اكسل', '/إكسل'],
  set: ['/ضبط', '/set']
};

function norm(text) {
  let t = String(text || '').trim();
  t = t.replace(/@\w+bot\b/gi, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function inList(t, list) {
  const low = t.toLowerCase();
  return list.some((x) => x.toLowerCase() === low);
}

function isCmd(t, key) {
  const full = norm(t).toLowerCase();
  if (inList(full, CMDS[key])) return true;
  const tok = full.split(' ')[0];
  return CMDS[key].some((x) => x.startsWith('/') && x.toLowerCase() === tok);
}

/* ================= أرقام عربية → لاتينية ================= */

function toLatinDigits(str) {
  const map = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9', '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };
  return String(str || '').replace(/[٠-٩۰-۹]/g, (d) => map[d] || d);
}

/* ================= أوامر المستخدم ================= */

async function cmdStart(env, u, from) {
  const s = await userStats(env, u.id);
  const link = await inviteLink(env, u.id);
  let body = TXT.welcome(link, s, money(s.per));
  if (u.status === 'review') {
    body += '\n\n⏳ ملحوظة: حسابك لسه في المراجعة، والرصيد هيتحسب بعد الموافقة.';
  }
  await send(env, from.id, body, { reply_markup: isAdmin(env, from.id) ? KB_ADMIN : KB_USER });
}

async function cmdBalance(env, u) {
  const s = await userStats(env, u.id);
  const min = Number(await getSetting(env, 'min_withdraw')) || 10;
  const extra = s.avail >= min
    ? { reply_markup: { inline_keyboard: [[{ text: '🏧 اسحب ' + money(s.avail), callback_data: 'w:new' }]] } }
    : { reply_markup: KB_USER };
  await send(env, u.id, TXT.balance(s, min), extra);
}

async function cmdInvites(env, u) {
  const s = await userStats(env, u.id);
  const link = await inviteLink(env, u.id);
  const pend = await q1(
    env,
    `SELECT COUNT(*) AS n FROM invites i JOIN users x ON x.id = i.invited_id
      WHERE i.inviter_id = ? AND x.status = 'review'`,
    u.id
  );
  await send(env, u.id, TXT.invites(s, link, pend ? pend.n : 0), { reply_markup: KB_USER });
}

async function cmdLink(env, u) {
  const link = await inviteLink(env, u.id);
  const s = await userStats(env, u.id);
  await send(env, u.id, `🔗 <b>لينك الدعوة بتاعك</b>\n\n${link}\n\nابعت اللينك ده لأي حد، وكل واحد يفتح البوت منه = ${money(s.per)} في رصيدك.`, { reply_markup: KB_USER });
}

async function startWithdraw(env, u) {
  const s = await userStats(env, u.id);
  const min = Number(await getSetting(env, 'min_withdraw')) || 10;
  if (s.avail < min) {
    await send(env, u.id, TXT.withdrawLow(s.avail, min, s.per), { reply_markup: KB_USER });
    return;
  }
  await qRun(env, 'UPDATE users SET state = ?, tmp = ? WHERE id = ?', 'amount', JSON.stringify({ avail: s.avail, min }), u.id);
  await send(env, u.id, TXT.withdrawAsk(s.avail, min), {
    reply_markup: { keyboard: [[{ text: 'إلغاء' }]], resize_keyboard: true }
  });
}

async function stepAmount(env, u, text) {
  const ctx = JSON.parse(u.tmp || '{}');
  const clean = toLatinDigits(text).replace(/[^\d.]/g, '');
  const amt = r2(parseFloat(clean));
  const avail = Number(ctx.avail || 0);
  const min = Number(ctx.min || 10);

  if (!Number.isFinite(amt) || amt <= 0) {
    await send(env, u.id, 'اكتب المبلغ أرقام بس، مثال: 10');
    return;
  }
  if (amt < min) {
    await send(env, u.id, `الحد الأدنى للسحب ${money(min)}.\nالمتاح عندك ${money(avail)} — اكتب مبلغ من ${money(min)} لـ${money(avail)}.`);
    return;
  }
  if (amt > avail + 0.001) {
    await send(env, u.id, `المتاح عندك ${money(avail)} بس. اكتب مبلغ أقل أو يساوي كده.`);
    return;
  }
  await qRun(env, 'UPDATE users SET state = ?, tmp = ? WHERE id = ?', 'phone', JSON.stringify({ amount: amt }), u.id);
  await send(env, u.id, TXT.withdrawPhone(amt));
}

async function stepPhone(env, u, text) {
  const ctx = JSON.parse(u.tmp || '{}');
  const phone = toLatinDigits(text).replace(/[^\d]/g, '');
  if (!/^01[0125]\d{8}$/.test(phone)) {
    await send(env, u.id, 'الرقم مش مظبوط. لازم ١١ رقم يبدأوا بـ 010 أو 011 أو 012 أو 015.\nابعت الرقم تاني.');
    return;
  }
  const s = await userStats(env, u.id);
  const amount = r2(ctx.amount);
  if (amount > s.avail + 0.001) {
    await qRun(env, 'UPDATE users SET state = NULL, tmp = NULL WHERE id = ?', u.id);
    await send(env, u.id, `المتاح اتغير وبقى ${money(s.avail)}. ابدأ طلب سحب جديد من زر 🏧 سحب.`, { reply_markup: KB_USER });
    return;
  }
  const res = await qRun(
    env,
    'INSERT INTO withdrawals (user_id, amount, phone, status, created_at) VALUES (?, ?, ?, ?, ?)',
    u.id, amount, phone, 'pending', nowSec()
  );
  const wid = (res && res.meta && res.meta.last_row_id) ? res.meta.last_row_id : 0;
  await qRun(env, 'UPDATE users SET state = NULL, tmp = NULL WHERE id = ?', u.id);
  await send(env, u.id, TXT.withdrawDone(wid, amount, phone), { reply_markup: KB_USER });
  await notifyAdminsNewWithdrawal(env, wid, u, amount, phone, s);
}

async function cmdHelp(env) {
  const per = Number(await getSetting(env, 'per_invite')) || 0.5;
  const min = Number(await getSetting(env, 'min_withdraw')) || 10;
  return TXT.help(money(per), money(min));
}

/* ================= موزّع الرسائل ================= */

export async function handleUpdate(env, update) {
  await ensureSchema(env);

  if (update.callback_query) return onCallback(env, update.callback_query);

  const msg = update.message || update.edited_message;
  if (!msg || !msg.from || msg.from.is_bot) return;
  const from = msg.from;
  const chat = msg.chat || {};

  if (chat.type !== 'private') {
    const uname = await getSetting(env, 'bot_username');
    await send(env, chat.id, `البوت ده بيشتغل في المحادثة الخاصة بس 👉 @${uname || ''}`);
    return;
  }

  const raw = msg.text || '';
  const text = norm(raw);
  let u = await q1(env, 'SELECT * FROM users WHERE id = ?', from.id);

  /* --- مستخدم جديد --- */
  let fresh = false;
  if (!u) {
    const m = raw.match(/^\/start(?:@\w+)?\s+(\S+)/i);
    u = await registerUser(env, from, m ? m[1] : null);
    if (!u) return;
    fresh = true;
    if (isCmd(text, 'start') || !text) {
      if (u.status === 'review') {
        const link = await inviteLink(env, u.id);
        const s = await userStats(env, u.id);
        await send(env, from.id, TXT.welcome(link, s, money(s.per)) + '\n\n⏳ حسابك في المراجعة، هنبلغك أول ما يتفعل.', { reply_markup: KB_USER });
      } else if (u.ref_by) {
        const inv = await q1(env, 'SELECT name FROM users WHERE id = ?', u.ref_by);
        const per = Number(await getSetting(env, 'per_invite')) || 0.5;
        const link = await inviteLink(env, u.id);
        const s = await userStats(env, u.id);
        await send(env, from.id, TXT.referred(inv ? inv.name : 'حد', money(per)) + `\n\n🔗 لينكك:\n${link}\n\n💰 رصيدك: ${money(s.avail)}`, { reply_markup: KB_USER });
      } else {
        await cmdStart(env, u, from);
      }
      return;
    }
  }

  /* --- تحديث آخر ظهور --- */
  await qRun(env, 'UPDATE users SET last_seen = ?, uname = ?, name = ? WHERE id = ?',
    nowSec(), from.username || null, displayName(from), from.id);

  const admin = isAdmin(env, from.id);

  if (u.status === 'blocked' && !admin) {
    await send(env, from.id, TXT.blocked());
    return;
  }
  if (u.status === 'review' && !admin) {
    if (isCmd(text, 'start') || isCmd(text, 'help')) {
      await send(env, from.id, TXT.reviewPending());
    } else {
      await send(env, from.id, TXT.reviewPending());
    }
    return;
  }

  /* --- /start يصفّر أي خطوة ناقصة --- */
  if (isCmd(text, 'start')) {
    if (u.state) await qRun(env, 'UPDATE users SET state = NULL, tmp = NULL WHERE id = ?', u.id);
    await cmdStart(env, u, from);
    return;
  }
  if (text === 'إلغاء' || text === 'الغاء' || text === '/cancel') {
    await qRun(env, 'UPDATE users SET state = NULL, tmp = NULL WHERE id = ?', u.id);
    await send(env, from.id, 'تم الإلغاء. اختار من الأزرار 👇', { reply_markup: admin ? KB_ADMIN : KB_USER });
    return;
  }

  /* --- خطوات السحب --- */
  if (u.state === 'amount') return stepAmount(env, u, text);
  if (u.state === 'phone') return stepPhone(env, u, text);

  /* --- الأوامر --- */
  if (isCmd(text, 'balance')) return cmdBalance(env, u);
  if (isCmd(text, 'invites')) return cmdInvites(env, u);
  if (isCmd(text, 'link')) return cmdLink(env, u);
  if (isCmd(text, 'withdraw')) return startWithdraw(env, u);
  if (isCmd(text, 'help')) return send(env, from.id, await cmdHelp(env), { reply_markup: admin ? KB_ADMIN : KB_USER });
  if (isCmd(text, 'id')) return send(env, from.id, `🆔 <b>${from.id}</b>`);

  /* --- الأدمن --- */
  if (isCmd(text, 'admin')) {
    if (!admin) return send(env, from.id, TXT.unknown(), { reply_markup: KB_USER });
    return send(env, from.id, '🛠 <b>لوحة الإدارة</b>\n\nاختار:', { reply_markup: adminMenuKb() });
  }
  if (isCmd(text, 'excel')) {
    if (!admin) return send(env, from.id, TXT.unknown(), { reply_markup: KB_USER });
    return sendExcel(env, from.id);
  }
  if (isCmd(text, 'set')) {
    if (!admin) return send(env, from.id, TXT.unknown(), { reply_markup: KB_USER });
    return adminSetCommand(env, from.id, text);
  }

  await send(env, from.id, TXT.unknown(), { reply_markup: admin ? KB_ADMIN : KB_USER });
}

/* ================= لوحة الأدمن ================= */

async function notifyAdminsNewWithdrawal(env, wid, u, amount, phone, s) {
  const body = `💸 <b>طلب سحب جديد #${wid}</b>

👤 ${esc(u.name)}${u.uname ? ' · ' + ltr('@' + u.uname) : ''}
🆔 <code>${u.id}</code>
💰 المبلغ: <b>${money(amount)}</b>
📱 الرقم: <code>${ltr(phone)}</code>
👥 دعواته: ${s.activeInvites}
💼 المتاح بعده: ${money(Math.max(0, r2(s.avail - amount)))}
🕒 ${dateAr(nowSec())}`;
  const kb = {
    inline_keyboard: [[
      { text: '✅ تم التحويل', callback_data: `wd:a:${wid}` },
      { text: '❌ رفض', callback_data: `wd:r:${wid}` }
    ]]
  };
  for (const id of adminIds(env)) {
    await send(env, id, body, { reply_markup: kb });
  }
}

async function adminStats(env) {
  const g = async (sql, ...a) => await q1(env, sql, ...a);
  const total = await g('SELECT COUNT(*) n FROM users');
  const active = await g("SELECT COUNT(*) n FROM users WHERE status = 'active'");
  const review = await g("SELECT COUNT(*) n FROM users WHERE status = 'review'");
  const blocked = await g("SELECT COUNT(*) n FROM users WHERE status = 'blocked'");
  const inv = await g('SELECT COUNT(*) n FROM invites');
  const pend = await g("SELECT COUNT(*) n, COALESCE(SUM(amount),0) s FROM withdrawals WHERE status = 'pending'");
  const paid = await g("SELECT COUNT(*) n, COALESCE(SUM(amount),0) s FROM withdrawals WHERE status = 'approved'");
  const per = Number(await getSetting(env, 'per_invite')) || 0.5;
  const min = Number(await getSetting(env, 'min_withdraw')) || 10;
  const activeInv = await g("SELECT COUNT(*) n FROM invites i JOIN users u ON u.id = i.invited_id WHERE u.status = 'active'");
  const held = await g("SELECT COALESCE(SUM(amount),0) s FROM withdrawals WHERE status IN ('pending','approved')");
  const earned = r2((activeInv ? activeInv.n : 0) * per);
  const free = Math.max(0, r2(earned - (held ? held.s : 0)));

  return `📊 <b>إحصائيات «ربح»</b>

👥 الأعضاء: <b>${total.n}</b>
   ✅ نشط: ${active.n} · ⏳ مراجعة: ${review.n} · 🚫 محظور: ${blocked.n}
🔗 الدعوات: <b>${inv.n}</b>
💰 إجمالي الأرصدة المتاحة: <b>${money(free)}</b>
💸 طلبات سحب معلقة: ${pend.n} (${money(pend.s)})
✅ مدفوع: ${paid.n} طلب (${money(paid.s)})

🎁 كل دعوة: ${money(per)} · 🏧 أقل سحب: ${money(min)}
🕒 ${dateAr(nowSec())}`;
}

async function adminUsers(env, page) {
  const size = 10;
  const tot = await q1(env, 'SELECT COUNT(*) n FROM users');
  const pages = Math.max(1, Math.ceil((tot ? tot.n : 0) / size));
  const p = Math.min(Math.max(1, page | 0), pages);
  const rows = await qAll(
    env,
    `SELECT u.id, u.name, u.uname, u.status,
            (SELECT COUNT(*) FROM invites i WHERE i.inviter_id = u.id) AS inv
       FROM users u ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
    size, (p - 1) * size
  );
  let t = `👥 <b>الأعضاء</b> — ${tot.n} حساب (صفحة ${p}/${pages})\n\n`;
  if (!rows.length) t += 'مفيش أعضاء لسه.';
  rows.forEach((r, i) => {
    const icon = r.status === 'active' ? '✅' : r.status === 'review' ? '⏳' : '🚫';
    t += `${(p - 1) * size + i + 1}. ${icon} ${esc(r.name || '')}${r.uname ? ' · ' + ltr('@' + r.uname) : ''}\n     🆔 <code>${r.id}</code> · 👥 ${r.inv} دعوة\n`;
  });
  const nav = [];
  if (p > 1) nav.push({ text: '⬅️ السابق', callback_data: `ad:u:${p - 1}` });
  if (p < pages) nav.push({ text: 'التالي ➡️', callback_data: `ad:u:${p + 1}` });
  const kb = [];
  if (nav.length) kb.push(nav);
  kb.push([{ text: '📊 Excel', callback_data: 'ad:xls' }, { text: '🔙 رجوع', callback_data: 'ad:menu' }]);
  return { text: t, kb: { inline_keyboard: kb } };
}

async function adminReview(env, page) {
  const size = 5;
  const tot = await q1(env, "SELECT COUNT(*) n FROM users WHERE status = 'review'");
  const pages = Math.max(1, Math.ceil((tot ? tot.n : 0) / size));
  const p = Math.min(Math.max(1, page | 0), pages);
  const rows = await qAll(
    env,
    "SELECT id, name, uname, created_at, ref_by, review_why FROM users WHERE status = 'review' ORDER BY created_at ASC LIMIT ? OFFSET ?",
    size, (p - 1) * size
  );
  if (!rows.length) {
    return { text: '✅ مفيش حسابات في المراجعة دلوقتي.', kb: { inline_keyboard: [[{ text: '🔙 رجوع', callback_data: 'ad:menu' }]] } };
  }
  let t = `⏳ <b>حسابات في المراجعة</b> — ${tot.n} (صفحة ${p}/${pages})\n\n`;
  rows.forEach((r, i) => {
    t += `${(p - 1) * size + i + 1}. 👤 ${esc(r.name || '')}${r.uname ? ' · ' + ltr('@' + r.uname) : ''}\n     🆔 <code>${r.id}</code> · 🕒 ${dateAr(r.created_at)}\n     ❓ ${esc(r.review_why || '—')}\n     👥 جاي من: ${r.ref_by || '—'}\n\n`;
  });
  const kb = rows.map((r) => ([
    { text: `✅ ${r.name || r.id}`.slice(0, 28), callback_data: `rv:a:${r.id}` },
    { text: '🚫 حظر', callback_data: `rv:b:${r.id}` }
  ]));
  kb.push([{ text: '🔙 رجوع', callback_data: 'ad:menu' }]);
  return { text: t, kb: { inline_keyboard: kb } };
}

async function adminWithdrawals(env, page) {
  const size = 5;
  const tot = await q1(env, "SELECT COUNT(*) n FROM withdrawals WHERE status = 'pending'");
  const pages = Math.max(1, Math.ceil((tot ? tot.n : 0) / size));
  const p = Math.min(Math.max(1, page | 0), pages);
  const rows = await qAll(
    env,
    `SELECT w.id, w.user_id, w.amount, w.phone, w.created_at, u.name, u.uname
       FROM withdrawals w LEFT JOIN users u ON u.id = w.user_id
      WHERE w.status = 'pending' ORDER BY w.created_at ASC LIMIT ? OFFSET ?`,
    size, (p - 1) * size
  );
  if (!rows.length) {
    return { text: '✅ مفيش طلبات سحب معلقة.', kb: { inline_keyboard: [[{ text: '🔙 رجوع', callback_data: 'ad:menu' }]] } };
  }
  let t = `💸 <b>طلبات سحب معلقة</b> — ${tot.n} (صفحة ${p}/${pages})\n\n`;
  rows.forEach((r, i) => {
    t += `#${r.id} · 👤 ${esc(r.name || '')} (<code>${r.user_id}</code>)\n     💰 <b>${money(r.amount)}</b> · 📱 <code>${ltr(r.phone)}</code>\n     🕒 ${dateAr(r.created_at)}\n\n`;
  });
  const kb = rows.map((r) => ([
    { text: `✅ #${r.id}`, callback_data: `wd:a:${r.id}` },
    { text: `❌ #${r.id}`, callback_data: `wd:r:${r.id}` }
  ]));
  kb.push([{ text: '🔙 رجوع', callback_data: 'ad:menu' }]);
  return { text: t, kb: { inline_keyboard: kb } };
}

async function adminSettings(env) {
  const per = Number(await getSetting(env, 'per_invite')) || 0.5;
  const min = Number(await getSetting(env, 'min_withdraw')) || 10;
  return `⚙️ <b>الإعدادات</b>

🎁 لكل دعوة: <b>${money(per)}</b>
🏧 أقل مبلغ سحب: <b>${money(min)}</b>

للتغيير ابعت:
<code>/ضبط per_invite 1</code> ← جنيه لكل دعوة
<code>/ضبط min_withdraw 20</code> ← أقل سحب

(الرصيد بيتحسب: عدد الدعوات × قيمة الدعوة)`;
}

async function adminSetCommand(env, chatId, text) {
  const m = text.match(/^\/?(?:ضبط|set)\s+(\S+)\s+(\S+)/i);
  if (!m) {
    return send(env, chatId, 'الشكل: <code>/ضبط per_invite 0.5</code> أو <code>/ضبط min_withdraw 10</code>');
  }
  const key = m[1].toLowerCase();
  const val = Number(toLatinDigits(m[2]));
  if (key !== 'per_invite' && key !== 'min_withdraw') {
    return send(env, chatId, 'المفاتيح المتاحة: <code>per_invite</code> أو <code>min_withdraw</code>');
  }
  if (!Number.isFinite(val) || val < 0) return send(env, chatId, 'القيمة غلط، اكتب رقم موجب.');
  await setSetting(env, key, val);
  return send(env, chatId, `✅ اتضبط: <code>${key}</code> = ${val}`);
}

/* ================= أزرار الرد ================= */

async function onCallback(env, cb) {
  const from = cb.from;
  const data = String(cb.data || '');
  const p = data.split(':');
  const chatId = cb.message && cb.message.chat ? cb.message.chat.id : from.id;
  const msgId = cb.message ? cb.message.message_id : null;

  if (p[0] === 'w' && p[1] === 'new') {
    const u = await q1(env, 'SELECT * FROM users WHERE id = ?', from.id);
    if (!u) { await answerCb(env, cb.id, 'ابعت /start الأول'); return; }
    await answerCb(env, cb.id);
    await startWithdraw(env, u);
    return;
  }

  if (!isAdmin(env, from.id)) { await answerCb(env, cb.id, 'مش مسموح'); return; }

  /* ---- لوحة الإدارة ---- */
  if (p[0] === 'ad') {
    if (p[1] === 'menu') {
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, '🛠 <b>لوحة الإدارة</b>\n\nاختار:', { reply_markup: adminMenuKb() });
      return;
    }
    if (p[1] === 'stats') {
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, await adminStats(env), { reply_markup: adminMenuKb() });
      return;
    }
    if (p[1] === 'u') {
      const v = await adminUsers(env, Number(p[2] || 1));
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, v.text, { reply_markup: v.kb });
      return;
    }
    if (p[1] === 'rv') {
      const v = await adminReview(env, Number(p[2] || 1));
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, v.text, { reply_markup: v.kb });
      return;
    }
    if (p[1] === 'wd') {
      const v = await adminWithdrawals(env, Number(p[2] || 1));
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, v.text, { reply_markup: v.kb });
      return;
    }
    if (p[1] === 'set') {
      await answerCb(env, cb.id);
      await editMsg(env, chatId, msgId, await adminSettings(env), { reply_markup: { inline_keyboard: [[{ text: '🔙 رجوع', callback_data: 'ad:menu' }]] } });
      return;
    }
    if (p[1] === 'xls') {
      await answerCb(env, cb.id, 'بجهز الملف...');
      await sendExcel(env, chatId);
      return;
    }
    await answerCb(env, cb.id);
    return;
  }

  /* ---- قرار على طلب سحب ---- */
  if (p[0] === 'wd') {
    const id = Number(p[2]);
    const w = await q1(env, 'SELECT * FROM withdrawals WHERE id = ?', id);
    if (!w) { await answerCb(env, cb.id, 'الطلب مش موجود'); return; }
    if (w.status !== 'pending') { await answerCb(env, cb.id, 'الطلب اتحسم قبل كده'); return; }

    if (p[1] === 'a') {
      await qRun(env, "UPDATE withdrawals SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ?", nowSec(), from.id, id);
      await answerCb(env, cb.id, 'تم ✅');
      await send(env, w.user_id, `✅ <b>تم تحويل ${money(w.amount)}</b>\n\n📱 على الرقم: <code>${ltr(w.phone)}</code>\n🧾 طلب #${w.id}\n\nشكراً ليك 🙏`, { reply_markup: KB_USER });
      if (msgId) {
        await editMsg(env, chatId, msgId, `✅ <b>طلب #${id} اتحول</b>\n\n👤 <code>${w.user_id}</code>\n💰 ${money(w.amount)}\n📱 <code>${ltr(w.phone)}</code>\n🕒 ${dateAr(nowSec())}`);
      }
      return;
    }
    if (p[1] === 'r') {
      await qRun(env, "UPDATE withdrawals SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?", nowSec(), from.id, id);
      await answerCb(env, cb.id, 'اترفض');
      await send(env, w.user_id, `❌ <b>طلب السحب #${w.id} مرفوض</b>\n\n💰 ${money(w.amount)} · 📱 <code>${w.phone}</code>\n\nرصيدك رجع زي ما هو. لو في مشكلة كلم الدعم.`, { reply_markup: KB_USER });
      if (msgId) {
        await editMsg(env, chatId, msgId, `❌ <b>طلب #${id} اترفض</b>\n\n👤 <code>${w.user_id}</code>\n💰 ${money(w.amount)}\n🕒 ${dateAr(nowSec())}`);
      }
      return;
    }
    await answerCb(env, cb.id);
    return;
  }

  /* ---- قرار على حساب في المراجعة ---- */
  if (p[0] === 'rv') {
    const id = Number(p[2]);
    const u = await q1(env, 'SELECT * FROM users WHERE id = ?', id);
    if (!u) { await answerCb(env, cb.id, 'الحساب مش موجود'); return; }

    if (p[1] === 'a') {
      await qRun(env, "UPDATE users SET status = 'active', review_why = NULL WHERE id = ?", id);
      await answerCb(env, cb.id, 'اتفعل ✅');
      const link = await inviteLink(env, id);
      await send(env, id, `✅ <b>تم تفعيل حسابك في «ربح»</b>\n\n🔗 لينك الدعوة بتاعك:\n${link}\n\nابدأ ابعت اللينك لأصحابك 💪`, { reply_markup: KB_USER });
      if (u.ref_by) await notifyInviter(env, u.ref_by, u.name, false);
      if (msgId) await editMsg(env, chatId, msgId, `✅ <b>اتفعل</b>: ${esc(u.name || '')} (<code>${id}</code>)`);
      return;
    }
    if (p[1] === 'b') {
      await qRun(env, "UPDATE users SET status = 'blocked' WHERE id = ?", id);
      await answerCb(env, cb.id, 'اتحظر 🚫');
      await send(env, id, '🚫 حسابك في «ربح» اتوقف.');
      if (msgId) await editMsg(env, chatId, msgId, `🚫 <b>اتحظر</b>: ${esc(u.name || '')} (<code>${id}</code>)`);
      return;
    }
    await answerCb(env, cb.id);
  }
}

/* ================= Excel ================= */

const STATUS_AR = { active: 'نشط', review: 'مراجعة', blocked: 'موقوف' };
const WD_AR = { pending: 'معلق', approved: 'اتحول', rejected: 'مرفوض' };

async function sendExcel(env, chatId) {
  const per = Number(await getSetting(env, 'per_invite')) || 0.5;
  const users = await qAll(env, 'SELECT * FROM users ORDER BY created_at ASC');
  const invites = await qAll(
    env,
    `SELECT i.*, a.name AS inviter_name, b.name AS invited_name
       FROM invites i
       LEFT JOIN users a ON a.id = i.inviter_id
       LEFT JOIN users b ON b.id = i.invited_id
      ORDER BY i.created_at ASC`
  );
  const wds = await qAll(
    env,
    `SELECT w.*, u.name AS user_name FROM withdrawals w
       LEFT JOIN users u ON u.id = w.user_id ORDER BY w.created_at ASC`
  );

  const act = await qAll(
    env,
    `SELECT i.inviter_id AS uid, COUNT(*) AS n FROM invites i
       JOIN users u ON u.id = i.invited_id
      WHERE u.status = 'active' GROUP BY i.inviter_id`
  );
  const actMap = {};
  act.forEach((r) => { actMap[r.uid] = r.n; });

  const spent = await qAll(
    env,
    "SELECT user_id, COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status IN ('pending','approved') GROUP BY user_id"
  );
  const spentMap = {};
  spent.forEach((r) => { spentMap[r.user_id] = r.s; });

  const nameById = {};
  users.forEach((u) => { nameById[u.id] = u.name || String(u.id); });

  const s1 = [['الرقم', 'الاسم', 'اليوزر', 'الحالة', 'الدعوات', 'الدعوات المحسوبة', 'الرصيد الكلي', 'اتسحب', 'المتاح', 'جاي من', 'تاريخ التسجيل']];
  users.forEach((u) => {
    const a = actMap[u.id] || 0;
    const earned = r2(a * per);
    const sp = r2(spentMap[u.id] || 0);
    s1.push([
      u.id, u.name || '', u.uname ? '@' + u.uname : '', STATUS_AR[u.status] || u.status,
      (invites.filter((i) => i.inviter_id === u.id).length), a,
      earned, sp, Math.max(0, r2(earned - sp)),
      u.ref_by ? (nameById[u.ref_by] || String(u.ref_by)) : '',
      dateAr(u.created_at)
    ]);
  });

  const s2 = [['#', 'الداعي', 'ايدي الداعي', 'اللي دخل', 'ايدي اللي دخل', 'حالة حسابه', 'التاريخ']];
  invites.forEach((i, k) => {
    const inv = users.find((u) => u.id === i.invited_id);
    s2.push([k + 1, i.inviter_name || '', i.inviter_id, i.invited_name || '', i.invited_id, inv ? (STATUS_AR[inv.status] || inv.status) : '—', dateAr(i.created_at)]);
  });

  const s3 = [['#', 'الاسم', 'ايدي المستخدم', 'المبلغ', 'رقم المحفظة', 'الحالة', 'تاريخ الطلب', 'تاريخ القرار']];
  wds.forEach((w) => {
    s3.push([w.id, w.user_name || '', w.user_id, r2(w.amount), w.phone, WD_AR[w.status] || w.status, dateAr(w.created_at), dateAr(w.decided_at)]);
  });

  const bytes = buildXlsx([
    { name: 'الأعضاء', rows: s1 },
    { name: 'الدعوات', rows: s2 },
    { name: 'السحوبات', rows: s3 }
  ]);

  const stamp = dateAr(nowSec()).slice(0, 10).replace(/-/g, '');
  await sendDocument(env, chatId, `rabh-${stamp}.xlsx`, bytes, `📊 بيانات «ربح» — ${users.length} عضو · ${invites.length} دعوة · ${wds.length} طلب سحب`);
}

async function sendDocument(env, chatId, filename, bytes, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', caption);
  fd.append(
    'document',
    new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    filename
  );
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
  try { return await res.json(); } catch (e) { return { ok: false }; }
}

/* ---------- ZIP (بدون ضغط) ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function zipStore(files) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const lh = new Uint8Array(30 + name.length);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0, true);
    dv.setUint16(8, 0, true);
    dv.setUint16(10, 0, true);
    dv.setUint16(12, 0x21, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, f.data.length, true);
    dv.setUint32(22, f.data.length, true);
    dv.setUint16(26, name.length, true);
    dv.setUint16(28, 0, true);
    lh.set(name, 30);
    locals.push(lh, f.data);

    const cd = new Uint8Array(46 + name.length);
    const dv2 = new DataView(cd.buffer);
    dv2.setUint32(0, 0x02014b50, true);
    dv2.setUint16(4, 20, true);
    dv2.setUint16(6, 20, true);
    dv2.setUint16(8, 0, true);
    dv2.setUint16(10, 0, true);
    dv2.setUint16(12, 0, true);
    dv2.setUint16(14, 0x21, true);
    dv2.setUint32(16, crc, true);
    dv2.setUint32(20, f.data.length, true);
    dv2.setUint32(24, f.data.length, true);
    dv2.setUint16(28, name.length, true);
    dv2.setUint32(42, offset, true);
    cd.set(name, 46);
    centrals.push(cd);
    offset += lh.length + f.data.length;
  }
  let cdSize = 0;
  for (const c of centrals) cdSize += c.length;
  const eocd = new Uint8Array(22);
  const dv3 = new DataView(eocd.buffer);
  dv3.setUint32(0, 0x06054b50, true);
  dv3.setUint16(8, files.length, true);
  dv3.setUint16(10, files.length, true);
  dv3.setUint32(12, cdSize, true);
  dv3.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const x of locals) { out.set(x, pos); pos += x.length; }
  for (const c of centrals) { out.set(c, pos); pos += c.length; }
  out.set(eocd, pos);
  return out;
}

/* ---------- XLSX ---------- */

function colName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function sheetXml(rows) {
  let out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
  rows.forEach((row, ri) => {
    out += '<row r="' + (ri + 1) + '">';
    row.forEach((cell, ci) => {
      if (cell === null || cell === undefined || cell === '') return;
      const ref = colName(ci) + (ri + 1);
      if (typeof cell === 'number' && isFinite(cell)) {
        out += '<c r="' + ref + '"><v>' + cell + '</v></c>';
      } else {
        out += '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(cell) + '</t></is></c>';
      }
    });
    out += '</row>';
  });
  out += '</sheetData></worksheet>';
  return out;
}

function buildXlsx(sheets) {
  const enc = new TextEncoder();
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const ct = H + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
    '</Types>';
  const rels = H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const wb = H + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets.map((s, i) => '<sheet name="' + xmlEsc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') +
    '</sheets></workbook>';
  const wbr = H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
    '</Relationships>';
  const files = [
    { name: '[Content_Types].xml', data: enc.encode(ct) },
    { name: '_rels/.rels', data: enc.encode(rels) },
    { name: 'xl/workbook.xml', data: enc.encode(wb) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(wbr) }
  ];
  sheets.forEach((s, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: enc.encode(sheetXml(s.rows)) }));
  return zipStore(files);
}

/* ================= مدخل الـWorker ================= */

const CORS = { 'content-type': 'application/json; charset=utf-8' };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    /* --- رابط التشغيل لمرة واحدة: يربط الويبهوك --- */
    if (path === '/setup') {
      const key = url.searchParams.get('key') || '';
      if (!env.SETUP_KEY) {
        return new Response('لازم تضيف SETUP_KEY في المتغيرات الأول.', { status: 500, headers: CORS });
      }
      if (key !== env.SETUP_KEY) {
        return new Response(JSON.stringify({ ok: false, error: 'المفتاح غلط' }), { status: 403, headers: CORS });
      }
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(env.SETUP_KEY)) {
        return new Response(JSON.stringify({ ok: false, error: 'SETUP_KEY لازم حروف وأرقام و - و _ بس' }), { status: 400, headers: CORS });
      }
      if (!env.BOT_TOKEN) {
        return new Response(JSON.stringify({ ok: false, error: 'لازم تضيف BOT_TOKEN الأول' }), { status: 500, headers: CORS });
      }
      try { await ensureSchema(env); } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'قاعدة البيانات مش مربوطة (binding DB)', detail: String(e) }), { status: 500, headers: CORS });
      }
      const me = await api(env, 'getMe', {});
      const username = me && me.ok && me.result ? me.result.username : '';
      if (username) await setSetting(env, 'bot_username', username);
      const hook = url.origin + '/webhook';
      const res = await api(env, 'setWebhook', {
        url: hook,
        secret_token: env.SETUP_KEY,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false
      });
      const admins = adminIds(env);
      return new Response(JSON.stringify({
        ok: !!(res && res.ok),
        bot: username ? '@' + username : '',
        webhook: hook,
        admins,
        telegram: res
      }, null, 2), { status: 200, headers: CORS });
    }

    /* --- الويبهوك --- */
    if (path === '/webhook') {
      if (request.method !== 'POST') return new Response('ok');
      if (env.SETUP_KEY) {
        const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
        if (secret !== env.SETUP_KEY) return new Response('forbidden', { status: 403 });
      }
      let update = null;
      try { update = await request.json(); } catch (e) { return new Response('ok'); }
      try {
        await handleUpdate(env, update);
      } catch (e) {
        console.error('update failed', e && e.stack ? e.stack : e);
      }
      return new Response('ok');
    }

    /* --- الصفحة الرئيسية --- */
    return new Response('بوت «ربح» شغال ✅  (v' + VERSION + ')', {
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    });
  }
};
