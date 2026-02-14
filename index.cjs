const { default: makeWASocket, useMultiFileAuthState, downloadContentFromMessage } = require("@whiskeysockets/baileys");
const P = require("pino");
const cron = require("node-cron");
const axios = require("axios");
const fs = require("fs");
const sharp = require("sharp");

/* ======================= HELP ======================= */
function helpText() {
  return `✅ *PMII Bot Aktif*

🧩 Stiker:
- !stiker  (kirim gambar pakai caption !stiker, atau reply gambar lalu ketik !stiker)

🕌 Sholat Jakarta:
- !setsholat  (aktifkan di grup ini)
- !ceksholat
- !offsholat

📌 Task/Deadline:
- !addtask <deadline> | <judul> | <PIC(optional)>
- !tasks
- !deltask <nomor>

👋 Welcome:
- !welcome

ℹ️ Lainnya:
- !help
`;
}

/* ======================= COOLDOWN (ANTI-SPAM) ======================= */
const lastReply = new Map();
const COOLDOWN_MS = 4000;
function canReply(chatId) {
  const now = Date.now();
  const prev = lastReply.get(chatId) || 0;
  if (now - prev < COOLDOWN_MS) return false;
  lastReply.set(chatId, now);
  return true;
}

/* ======================= TASK DB ======================= */
const DB_TASKS = "tasks.json";
const tasksDB = fs.existsSync(DB_TASKS) ? JSON.parse(fs.readFileSync(DB_TASKS, "utf8")) : {};

function saveTasks() {
  fs.writeFileSync(DB_TASKS, JSON.stringify(tasksDB, null, 2));
}
function addTask(groupId, item) {
  tasksDB[groupId] = tasksDB[groupId] || [];
  tasksDB[groupId].push(item);
  saveTasks();
}
function listTasks(groupId) {
  return tasksDB[groupId] || [];
}
function delTask(groupId, idx) {
  if (!tasksDB[groupId]) return false;
  if (idx < 1 || idx > tasksDB[groupId].length) return false;
  tasksDB[groupId].splice(idx - 1, 1);
  saveTasks();
  return true;
}

/* ======================= STICKER ======================= */
async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function imageToSticker(imageMsg) {
  const stream = await downloadContentFromMessage(imageMsg, "image");
  const buffer = await streamToBuffer(stream);

  return sharp(buffer)
    .resize(512, 512, { fit: "inside" })
    .webp({ quality: 80 })
    .toBuffer();
}

/* ======================= SHOLAT CONFIG ======================= */
const CFG_FILE = "config.json";
const cfg = fs.existsSync(CFG_FILE)
  ? JSON.parse(fs.readFileSync(CFG_FILE, "utf8"))
  : { sholatGroupJid: "" };

function saveCfg() {
  fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
}

let sholatTasks = [];

function clearSholatTasks() {
  for (const t of sholatTasks) {
    try { t.stop(); } catch {}
  }
  sholatTasks = [];
}

async function fetchJakartaTimings() {
  const url = "https://api.aladhan.com/v1/timingsByCity?city=Jakarta&country=Indonesia&method=2";
  const res = await axios.get(url);
  return res.data?.data?.timings;
}

function scheduleOne(name, time, sock) {
  const m = String(time).match(/(\d{1,2}):(\d{2})/);
  if (!m) return;
  const h = Number(m[1]);
  const min = Number(m[2]);

  const expr = `${min} ${h} * * *`;

  const task = cron.schedule(expr, async () => {
    if (!cfg.sholatGroupJid) return;
    await sock.sendMessage(cfg.sholatGroupJid, {
      text: `🕌 Pengingat Sholat: *${name}* (Jakarta)\nSilakan bersiap 🙏`,
    });
  }, { timezone: "Asia/Jakarta" });

  sholatTasks.push(task);
}

async function setupSholat(sock) {
  if (!cfg.sholatGroupJid) return;

  const timings = await fetchJakartaTimings();
  clearSholatTasks();

  scheduleOne("Subuh", timings.Fajr, sock);
  scheduleOne("Dzuhur", timings.Dhuhr, sock);
  scheduleOne("Ashar", timings.Asr, sock);
  scheduleOne("Maghrib", timings.Maghrib, sock);
  scheduleOne("Isya", timings.Isha, sock);

  console.log("✅ Jadwal sholat aktif untuk grup:", cfg.sholatGroupJid);
}

function scheduleDailyRefresh(sock) {
  cron.schedule("5 0 * * *", async () => {
    try { await setupSholat(sock); }
    catch (e) { console.log("❌ Refresh sholat gagal:", e?.message); }
  }, { timezone: "Asia/Jakarta" });
}

/* ======================= BOT MAIN ======================= */
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("auth");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" }),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    if (u.connection === "open") {
      console.log("✅ Bot tersambung & siap (Gratis mode).");
      try {
        await setupSholat(sock);
        scheduleDailyRefresh(sock);
      } catch (e) {
        console.log("❌ Setup sholat gagal:", e?.message);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    const msg = messages?.[0];
    if (!msg?.message) return;

    const from = msg.key.remoteJid;
    const isGroup = from?.endsWith("@g.us");
    const fromMe = msg.key.fromMe;
    if (fromMe || !isGroup) return;

    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      "";

    const lower = (text || "").toLowerCase();

    // ===== Auto-reply keyword (gratis) =====
    // (Boleh kamu tambah sesuai kebutuhan)
    if (lower.includes("mapaba")) {
      if (canReply(from)) {
        await sock.sendMessage(from, {
          text: "📌 MAPABA checklist: TOR/Proposal, Panitia, Rundown, Perizinan tempat, Konsumsi, Publikasi.\nGunakan !tasks untuk deadline."
        }, { quoted: msg });
      }
    }

    // ===== Filter kata kasar (opsional) =====
    const BAD_WORDS = ["anjing", "bangsat", "kontol"];
    if (BAD_WORDS.some(w => lower.includes(w))) {
      if (canReply(from)) {
        await sock.sendMessage(from, { text: "⚠️ Mohon jaga bahasa di grup ya 🙏" }, { quoted: msg });
      }
      return;
    }

    // ===== STIKER (gambar) =====
    const imageMsg = msg.message.imageMessage;
    const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
    const isStickerCmd = (text || "").trim().toLowerCase() === "!stiker";

    if (isStickerCmd && (imageMsg || quoted?.imageMessage)) {
      if (!canReply(from)) return;
      try {
        await sock.sendMessage(from, { text: "🧩 Membuat stiker..." }, { quoted: msg });
        const stickerBuf = imageMsg
          ? await imageToSticker(imageMsg)
          : await imageToSticker(quoted.imageMessage);

        await sock.sendMessage(from, { sticker: stickerBuf }, { quoted: msg });
      } catch (e) {
        await sock.sendMessage(from, { text: "❌ Gagal membuat stiker." }, { quoted: msg });
      }
      return;
    }

    // ===== Commands =====
    if (!text || !text.startsWith("!")) return;
    if (!canReply(from)) return;

    const [cmdRaw, ...rest] = text.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const content = rest.join(" ").trim();

    if (cmd === "!help") {
      await sock.sendMessage(from, { text: helpText() }, { quoted: msg });
      return;
    }

    if (cmd === "!welcome") {
      await sock.sendMessage(from, {
        text: "👋 Selamat datang di grup pengurus PMII.\nMohon perkenalkan: Nama, Jabatan/Divisi.\nKetik !help untuk fitur bot."
      }, { quoted: msg });
      return;
    }

    // ===== Sholat =====
    if (cmd === "!setsholat") {
      cfg.sholatGroupJid = from;
      saveCfg();
      await sock.sendMessage(from, { text: "✅ Pengingat sholat AKTIF untuk grup ini (Jakarta)." }, { quoted: msg });
      await setupSholat(sock);
      return;
    }

    if (cmd === "!offsholat") {
      cfg.sholatGroupJid = "";
      saveCfg();
      clearSholatTasks();
      await sock.sendMessage(from, { text: "🛑 Pengingat sholat dimatikan." }, { quoted: msg });
      return;
    }

    if (cmd === "!ceksholat") {
      await sock.sendMessage(from, {
        text: `📌 Pengingat sholat: ${cfg.sholatGroupJid ? "AKTIF" : "BELUM AKTIF"}\nAktifkan: !setsholat`
      }, { quoted: msg });
      return;
    }

    // ===== Tasks =====
    if (cmd === "!addtask") {
      // format: !addtask 20 Feb 2026 | Proposal MAPABA | Fulan
      const parts = content.split("|").map(s => s.trim());
      if (parts.length < 2) {
        await sock.sendMessage(from, { text: "Format: !addtask <deadline> | <judul> | <PIC(optional)>" }, { quoted: msg });
        return;
      }
      addTask(from, { deadline: parts[0], title: parts[1], pic: parts[2] || "-" });
      await sock.sendMessage(from, { text: "✅ Task ditambahkan." }, { quoted: msg });
      return;
    }

    if (cmd === "!tasks") {
      const items = listTasks(from);
      if (!items.length) {
        await sock.sendMessage(from, { text: "📭 Belum ada task.\nTambah: !addtask <deadline> | <judul> | <PIC>" }, { quoted: msg });
        return;
      }
      const out = items.map((t, i) => `${i + 1}. [${t.deadline}] ${t.title} (PIC: ${t.pic})`).join("\n");
      await sock.sendMessage(from, { text: `📌 Daftar Task:\n${out}\n\nHapus: !deltask <nomor>` }, { quoted: msg });
      return;
    }

    if (cmd === "!deltask") {
      const n = parseInt(content, 10);
      if (!n) {
        await sock.sendMessage(from, { text: "Format: !deltask <nomor>" }, { quoted: msg });
        return;
      }
      const ok = delTask(from, n);
      await sock.sendMessage(from, { text: ok ? "🗑️ Task dihapus." : "❌ Nomor task tidak valid." }, { quoted: msg });
      return;
    }

    // Command tidak dikenal
    await sock.sendMessage(from, { text: "Perintah tidak dikenal. Ketik !help" }, { quoted: msg });
  });
}

startBot().catch(console.error);
