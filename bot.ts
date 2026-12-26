import { createServer } from "node:http";
import { Bot, InlineKeyboard } from "grammy";
import { DatabaseSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const { BOT_TOKEN, DATA_KEY, ADMIN_ID, CALENDAR_URLS } = process.env;
if (!BOT_TOKEN || !DATA_KEY)
  throw new Error("BOT_TOKEN or DATA_KEY missing in .env");
const key = Buffer.from(DATA_KEY, "hex");

// Replace these with the platform's real fields
const FIELDS = [
  { key: "fullName", label: "الاسم الكامل", pattern: /^.{5,80}$/ },
  { key: "nationalId", label: "الرقم الوطني", pattern: /^\d{5,20}$/ },
  {
    key: "birthDate",
    label: "تاريخ الميلاد (YYYY-MM-DD)",
    pattern: /^\d{4}-\d{2}-\d{2}$/,
  },
];

// ---------- storage ----------
const db = new DatabaseSync("data.db");
db.exec(`CREATE TABLE IF NOT EXISTS applicants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0
)`);

function encrypt(text: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function decrypt(value: string) {
  const raw = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([
    decipher.update(raw.subarray(28)),
    decipher.final(),
  ]).toString("utf8");
}

// accepts 2001-1-1 or 25/03/1995 (day first) and returns YYYY-MM-DD, or null
function parseDate(text: string) {
  const ymd = text.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
  const dmy = text.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/);
  const parts = ymd
    ? [ymd[1], ymd[2], ymd[3]]
    : dmy
      ? [dmy[3], dmy[2], dmy[1]]
      : null;
  if (!parts) return null;

  const [y, m, d] = parts.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const real =
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d;
  return real && date <= new Date() ? date.toISOString().slice(0, 10) : null;
}

// ---------- bot ----------
const bot = new Bot(BOT_TOKEN);
const pm = bot.chatType("private");
const drafts = new Map<number, Record<string, string>>();

pm.command("start", (ctx) =>
  ctx.reply(
    "مرحبا!\n/new إضافة شخص\n/list عرض الأشخاص\n/delete رقم - حذف\n/cancel إلغاء",
  ),
);

pm.command("id", (ctx) => ctx.reply(String(ctx.from.id)));

pm.command("new", (ctx) => {
  drafts.set(ctx.from.id, {});
  return ctx.reply(FIELDS[0].label);
});

pm.command("cancel", (ctx) => {
  drafts.delete(ctx.from.id);
  return ctx.reply("تم الإلغاء");
});

pm.command("list", (ctx) => {
  const rows = db
    .prepare("SELECT id, data FROM applicants WHERE user_id = ?")
    .all(ctx.from.id);
  const lines = rows.map(
    (r) => `#${r.id} ${JSON.parse(decrypt(String(r.data))).fullName}`,
  );
  return ctx.reply(lines.join("\n") || "لا يوجد أشخاص بعد. استخدم /new");
});

pm.command("delete", (ctx) => {
  const result = db
    .prepare("DELETE FROM applicants WHERE id = ? AND user_id = ?")
    .run(Number(ctx.match), ctx.from.id);
  return ctx.reply(result.changes ? "تم الحذف" : "اكتب مثلاً: /delete 1");
});

pm.on("message:text", (ctx) => {
  const draft = drafts.get(ctx.from.id);
  const field = draft && FIELDS[Object.keys(draft).length];
  if (!draft || !field) return ctx.reply("استخدم /new لإضافة شخص");

  // accept Arabic digits too
  const value = ctx.message.text
    .trim()
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const clean =
    field.key === "birthDate"
      ? parseDate(value)
      : field.pattern.test(value)
        ? value
        : null;
  if (!clean) return ctx.reply(`قيمة غير صحيحة. ${field.label}`);
  draft[field.key] = clean;

  const next = FIELDS[Object.keys(draft).length];
  if (next) return ctx.reply(next.label);

  const summary = FIELDS.map((f) => `${f.label}: ${draft[f.key]}`).join("\n");
  return ctx.reply(summary, {
    reply_markup: new InlineKeyboard()
      .text("✅ حفظ", "save")
      .text("❌ إلغاء", "discard"),
  });
});

pm.callbackQuery(["save", "discard"], async (ctx) => {
  const draft = drafts.get(ctx.from.id);
  await ctx.answerCallbackQuery();
  if (!draft || Object.keys(draft).length < FIELDS.length) return;
  drafts.delete(ctx.from.id);
  if (ctx.callbackQuery.data === "discard")
    return ctx.editMessageText("تم الإلغاء");

  db.prepare("INSERT INTO applicants (user_id, data) VALUES (?, ?)").run(
    ctx.from.id,
    encrypt(JSON.stringify(draft)),
  );
  await ctx.editMessageText("تم الحفظ ✅ لإضافة شخص آخر: /new");
});

// ---------- platform watcher ----------
// CALENDAR_URLS=https://appointment.visafg.com/calendar/7,https://appointment.visafg.com/calendar/9
const calendars = (CALENDAR_URLS ?? "")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
const lastSeen = new Map<string, string>();

/** Dates with free slots on one calendar page, e.g. "2027-01-05 (3)". */
async function availableDates(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const cells = (await res.text()).match(/<tr[^>]*calendar-dates[^>]*>/g) ?? [];
  if (cells.length === 0)
    console.warn("No calendar cells found, page layout may have changed:", url);

  const found: string[] = [];
  for (const tag of cells) {
    const date = tag.match(/data-date="([^"]*)"/)?.[1];
    const remaining = Number(tag.match(/data-remaining="(\d+)"/)?.[1] ?? 0);
    if (date && remaining > 0) found.push(`${date} (${remaining})`);
  }
  return found;
}

/** The calendar page plus the next two months, e.g. ...calendar/7?month=2027-01 */
function monthUrls(url: string) {
  const urls = [url];
  const now = new Date();
  for (let i = 1; i <= 2; i++) {
    const m = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1),
    );
    urls.push(
      `${url}?month=${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, "0")}`,
    );
  }
  return urls;
}

async function checkPlatform() {
  for (const url of calendars.flatMap(monthUrls)) {
    try {
      const found = (await availableDates(url)).join("\n");
      // alert when slots appear or change, not on every check
      if (found && found !== lastSeen.get(url)) {
        await bot.api.sendMessage(ADMIN_ID!, `مواعيد متاحة!\n${found}\n${url}`);
      }
      lastSeen.set(url, found);
    } catch (error) {
      console.error("Check failed:", url, error);
    }
  }
}

if (calendars.length && ADMIN_ID) {
  checkPlatform();
  setInterval(checkPlatform, 5 * 60_000);
}

// Render's free web service needs an open port, and an outside pinger keeps it awake.
createServer((_req, res) => res.end("ok")).listen(
  Number(process.env.PORT) || 3000,
);

bot.catch((err) => console.error(err.error));
bot.start({ onStart: (me) => console.log(`@${me.username} is running`) });
