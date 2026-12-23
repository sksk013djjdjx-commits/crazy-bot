/**
 * ============================================================
 *  Developer : —͞Sk𒆜Crazy Boy..⎯͢⎯
 *  Project   : Multi-Session WhatsApp + Telegram Control Bot
 * ============================================================
 */

const TelegramBot = require("node-telegram-bot-api");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const fs = require("fs");
const path = require("path");

// ================= CONFIGURATION =================
// Environment Variable থেকে টোকেন নেওয়া হবে (যেমন: TELEGRAM_TOKEN)
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "";
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const DEVELOPER_NAME = "—͞Sk𒆜Crazy Boy..⎯͢⎯";
const SESSIONS_DIR = path.join(__dirname, "sessions");
const MAX_CONCURRENT_RESTORES = 3;
const START_TIME = Date.now();

if (!TELEGRAM_TOKEN) {
  console.error("❌ TELEGRAM_TOKEN সেট করা নেই! আগে Env Variable-এ TELEGRAM_TOKEN দাও।");
  process.exit(1);
}

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const activeSessions = new Map(); // phone -> { sock, status, connectedAt }
const reconnectTimers = new Map(); // phone -> timeoutId
const connectingLock = new Set(); // ডুপ্লিকেট কানেকশন লক

const tgBot = new TelegramBot(TELEGRAM_TOKEN, {
  polling: {
    interval: 1000,
    params: { timeout: 30 }
  }
});

console.log(`✅ Telegram Control Bot চালু হয়েছে | Dev: ${DEVELOPER_NAME}`);

// ================= HELPERS =================
function isAuthorizedUserId(userId) {
  if (ADMIN_IDS.length === 0) return true;
  return ADMIN_IDS.includes(String(userId));
}

function cleanPhone(input) {
  return String(input || "").replace(/[^0-9]/g, "");
}

function formatUptime(ms) {
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function clearReconnectTimer(phone) {
  if (reconnectTimers.has(phone)) {
    clearTimeout(reconnectTimers.get(phone));
    reconnectTimers.delete(phone);
  }
}

function buildStatusText() {
  const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const heapMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  return (
    `⚙️ *System Status*\n` +
    `• Active Sessions: *${activeSessions.size}*\n` +
    `• Memory (RSS): *${rssMb} MB*\n` +
    `• Heap Used: *${heapMb} MB*\n` +
    `• Uptime: *${formatUptime(Date.now() - START_TIME)}*\n` +
    `_Dev: ${DEVELOPER_NAME}_`
  );
}

function buildListText() {
  const entries = Array.from(activeSessions.entries());
  if (entries.length === 0) {
    return "📭 বর্তমানে কোনো সক্রিয় WhatsApp সেশন নেই।";
  }
  const lines = entries.map(([phone, info], i) => `${i + 1}. \`${phone}\` — *${info.status}*`);
  return `📊 *মোট সেশন:* ${entries.length}\n\n${lines.join("\n")}`;
}

// ================= WHATSAPP SESSION ENGINE =================
async function startWhatsAppSession(rawNumber, notifyChatId = null, isRestore = false) {
  const phone = cleanPhone(rawNumber);
  if (!phone || phone.length < 10 || phone.length > 15) {
    if (notifyChatId) {
      await tgBot.sendMessage(
        notifyChatId,
        "❌ নম্বরটি সঠিক নয়। দেশের কোডসহ (যেমন `8801712345678`) দাও।",
        { parse_mode: "Markdown" }
      );
    }
    return;
  }

  if (connectingLock.has(phone)) {
    if (notifyChatId) {
      await tgBot.sendMessage(notifyChatId, `⏳ \`${phone}\` ইতিমধ্যে কানেক্ট হওয়ার প্রসেসে আছে।`, {
        parse_mode: "Markdown"
      });
    }
    return;
  }

  connectingLock.add(phone);
  clearReconnectTimer(phone);

  const sessionPath = path.join(SESSIONS_DIR, phone);
  fs.mkdirSync(sessionPath, { recursive: true });

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const existing = activeSessions.get(phone);
    if (existing?.sock) {
      try {
        existing.sock.ev.removeAllListeners();
        existing.sock.end(undefined);
      } catch {}
    }

    const sock = makeWASocket({
      version,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false
    });

    activeSessions.set(phone, {
      sock,
      status: state.creds.registered ? "connecting" : "pairing",
      connectedAt: null
    });

    sock.ev.on("creds.update", saveCreds);

    if (!state.creds.registered && notifyChatId) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(phone);
          const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
          await tgBot.sendMessage(
            notifyChatId,
            `🔐 *WhatsApp Pairing Code*\n\n` +
              `📱 নম্বর: \`${phone}\`\n` +
              `🔑 কোড: \`${formatted}\`\n\n` +
              `WhatsApp > Linked Devices > Link with phone number-এ বসাও।\n` +
              `_Dev: ${DEVELOPER_NAME}_`,
            { parse_mode: "Markdown" }
          );
        } catch (err) {
          console.error(`Pairing error (${phone}):`, err?.message || err);
          await tgBot.sendMessage(
            notifyChatId,
            `❌ \`${phone}\`-এর পেয়ারিং কোড আনা যায়নি। একটু পর আবার চেষ্টা করো।`,
            { parse_mode: "Markdown" }
          );
          activeSessions.delete(phone);
        }
      }, 2500);
    }

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        activeSessions.set(phone, {
          sock,
          status: "online",
          connectedAt: Date.now()
        });
        console.log(`✅ WA Connected: ${phone}`);
        if (notifyChatId) {
          await tgBot.sendMessage(
            notifyChatId,
            `🎉 *কানেক্ট হয়েছে!*\n📱 নম্বর: \`${phone}\`\n🤖 স্ট্যাটাস: Online`,
            { parse_mode: "Markdown" }
          );
        }
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        activeSessions.delete(phone);
        console.log(`⚠️ WA Closed (${phone}) | Code: ${statusCode || "unknown"} | LoggedOut: ${loggedOut}`);

        if (loggedOut) {
          fs.rmSync(sessionPath, { recursive: true, force: true });
          if (notifyChatId) {
            await tgBot.sendMessage(
              notifyChatId,
              `🚪 \`${phone}\` লগআউট হয়েছে এবং সেশন মুছে ফেলা হয়েছে।`,
              { parse_mode: "Markdown" }
            );
          }
        } else {
          const delay = isRestore ? 8000 : 5000;
          const timer = setTimeout(() => {
            startWhatsAppSession(phone, null, true);
          }, delay);
          reconnectTimers.set(phone, timer);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages }) => {
      const msg = messages?.[0];
      if (!msg?.message || msg.key?.fromMe) return;

      const jid = msg.key.remoteJid;
      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        "";
      const cmd = text.trim().toLowerCase();

      if (cmd === ".ping") {
        await sock.sendMessage(jid, {
          text: `🏓 *Pong!*\n📱 Session: ${phone}\n👑 Dev: ${DEVELOPER_NAME}`
        });
      } else if (cmd === ".menu") {
        await sock.sendMessage(jid, {
          text:
            `╔═══[ *SK CRAZY BOY BOT* ]═══╗\n` +
            `║ • .ping  — স্ট্যাটাস চেক\n` +
            `║ • .menu  — কমান্ড লিস্ট\n` +
            `║ • .owner — ডেভেলপার তথ্য\n` +
            `╚════════════════════════╝`
        });
      } else if (cmd === ".owner") {
        await sock.sendMessage(jid, {
          text: `👑 *Developer:* ${DEVELOPER_NAME}\n📱 Active Number: ${phone}`
        });
      }
    });
  } catch (err) {
    console.error(`Session start failed (${phone}):`, err?.message || err);
    activeSessions.delete(phone);
    if (notifyChatId) {
      await tgBot.sendMessage(notifyChatId, `❌ \`${phone}\` চালু করা যায়নি।`, {
        parse_mode: "Markdown"
      });
    }
  } finally {
    connectingLock.delete(phone);
  }
}

// ================= TELEGRAM COMMANDS =================
tgBot.onText(/\/start/, async (msg) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  await tgBot.sendMessage(
    msg.chat.id,
    `👋 *Multi-Session WhatsApp Controller*\n\n` +
      `• \`/connect 8801XXXXXXXXX\` — নতুন নম্বর পেয়ার করো\n` +
      `• \`/list\` — সক্রিয় সেশন তালিকা\n` +
      `• \`/status\` — RAM, আপটাইম ও মোট সেশন\n` +
      `• \`/send 8801XXXXXXXXX মেসেজ\` — নির্দিষ্ট সেশন থেকে মেসেজ পাঠাও\n` +
      `• \`/disconnect 8801XXXXXXXXX\` — সেশন বন্ধ ও ডিলিট\n\n` +
      `_Dev: ${DEVELOPER_NAME}_`,
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "📊 List", callback_data: "cmd_list" },
            { text: "⚙️ Status", callback_data: "cmd_status" }
          ]
        ]
      }
    }
  );
});

tgBot.on("callback_query", async (query) => {
  if (!isAuthorizedUserId(query.from?.id)) return;
  const chatId = query.message?.chat?.id;
  if (!chatId) return;

  if (query.data === "cmd_list") {
    await tgBot.sendMessage(chatId, buildListText(), { parse_mode: "Markdown" });
  } else if (query.data === "cmd_status") {
    await tgBot.sendMessage(chatId, buildStatusText(), { parse_mode: "Markdown" });
  }
  await tgBot.answerCallbackQuery(query.id).catch(() => {});
});

tgBot.onText(/\/connect (.+)/, async (msg, match) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  const phone = cleanPhone(match[1]);
  await tgBot.sendMessage(msg.chat.id, `⏳ \`${phone}\`-এর জন্য পেয়ারিং শুরু হচ্ছে...`, {
    parse_mode: "Markdown"
  });
  startWhatsAppSession(phone, msg.chat.id, false);
});

tgBot.onText(/\/list/, async (msg) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  await tgBot.sendMessage(msg.chat.id, buildListText(), { parse_mode: "Markdown" });
});

tgBot.onText(/\/status/, async (msg) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  await tgBot.sendMessage(msg.chat.id, buildStatusText(), { parse_mode: "Markdown" });
});

tgBot.onText(/\/send (\d+) ([\s\S]+)/, async (msg, match) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  const phone = cleanPhone(match[1]);
  const text = match[2].trim();
  const entry = activeSessions.get(phone);

  if (!entry?.sock || entry.status !== "online") {
    return tgBot.sendMessage(msg.chat.id, `❌ \`${phone}\` বর্তমানে অনলাইনে নেই।`, {
      parse_mode: "Markdown"
    });
  }

  try {
    await entry.sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
    await tgBot.sendMessage(msg.chat.id, `✅ \`${phone}\` থেকে মেসেজ পাঠানো হয়েছে।`, {
      parse_mode: "Markdown"
    });
  } catch (err) {
    await tgBot.sendMessage(msg.chat.id, `❌ পাঠাতে সমস্যা হয়েছে: ${err?.message || err}`);
  }
});

tgBot.onText(/\/disconnect (.+)/, async (msg, match) => {
  if (!isAuthorizedUserId(msg.from?.id)) return;
  const phone = cleanPhone(match[1]);
  clearReconnectTimer(phone);

  const entry = activeSessions.get(phone);
  if (entry?.sock) {
    try {
      await entry.sock.logout();
    } catch {}
    activeSessions.delete(phone);
  }

  fs.rmSync(path.join(SESSIONS_DIR, phone), { recursive: true, force: true });
  await tgBot.sendMessage(msg.chat.id, `✅ \`${phone}\` ডিসকানেক্ট ও সেশন মুছে ফেলা হয়েছে।`, {
    parse_mode: "Markdown"
  });
});

// ================= RESTORE SAVED SESSIONS =================
async function restoreSessions() {
  const folders = fs.readdirSync(SESSIONS_DIR).filter((name) => {
    const full = path.join(SESSIONS_DIR, name);
    return fs.statSync(full).isDirectory() && /^\d{10,15}$/.test(name);
  });

  if (folders.length === 0) return;
  console.log(`🔄 ${folders.length}টি সেভ করা সেশন ধাপে ধাপে চালু হচ্ছে...`);

  for (let i = 0; i < folders.length; i += MAX_CONCURRENT_RESTORES) {
    const batch = folders.slice(i, i + MAX_CONCURRENT_RESTORES);
    await Promise.all(batch.map((phone) => startWhatsAppSession(phone, null, true)));
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ================= SAFETY & SHUTDOWN =================
process.on("unhandledRejection", (err) => {
  console.error("Unhandled Rejection:", err?.message || err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err?.message || err);
});

function shutdown() {
  console.log("🛑 Shutting down gracefully...");
  for (const timer of reconnectTimers.values()) clearTimeout(timer);
  tgBot.stopPolling().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

restoreSessions();
