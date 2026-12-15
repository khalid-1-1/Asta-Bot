import fs from "fs";
import os from "os";
import path from "path";
import { spawn, execFile } from "child_process";
import { fileURLToPath } from "url";
import { getAccountDataDir } from "../../core/account/paths.js";
import { normAr, splitText } from "../../utils/astaText.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONFIRM_TTL_MS = 60_000;

export const AstaPlugin = Object.freeze({
  command: ["server", "سيرفر"],
  description: "معلومات كاملة عن السيرفر وإعادة تشغيل البوت أو الجهاز (للمطور فقط)",
  usage: "server | server ريستارت | server ريبوت",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "on",
  asta: "on",
});

const HELP = [
  "🖥️ *server — السيرفر*",
  "",
  "• `{prefix}server` — ملخص شامل",
  "• `{prefix}server نظام` / `معالج` / `ذاكرة` / `قرص` / `شبكة` / `عملية` / `حسابات` / `بيئة`",
  "• `{prefix}server ip` — الـ IP العام",
  "• `{prefix}server لوج 20` — آخر أسطر اللوج",
  "",
  "🔄 *إعادة التشغيل* (بتطلب تأكيد خلال 60 ثانية):",
  "• `{prefix}server ريستارت` — يعيد تشغيل البوت كله (السوبرفايزر وكل الحسابات)",
  "• `{prefix}server ريستارت حساب` — يعيد تشغيل الحساب ده بس",
  "• `{prefix}server ريبوت` — يعيد تشغيل الجهاز نفسه (محتاج صلاحيات)",
  "• `{prefix}server تأكيد` / `{prefix}server الغاء`",
].join("\n");

const WORDS = {
  overview: ["ملخص", "عام", "all", "info", "كل"],
  system: ["نظام", "system", "os"],
  cpu: ["معالج", "cpu"],
  memory: ["ذاكرة", "رام", "ram", "mem", "memory"],
  disk: ["قرص", "تخزين", "disk", "storage"],
  network: ["شبكة", "network", "net"],
  ip: ["ip", "اي_بي", "ايبي"],
  process: ["عملية", "process", "proc", "نود", "node"],
  accounts: ["حسابات", "accounts", "حساب"],
  env: ["بيئة", "env", "environment"],
  logs: ["لوج", "logs", "log", "سجل"],
  restart: ["ريستارت", "restart", "اعادة", "اعاده", "رستارت"],
  reboot: ["ريبوت", "reboot"],
  confirm: ["تاكيد", "confirm", "نعم", "yes"],
  cancel: ["الغاء", "cancel", "لا", "no"],
  help: ["مساعدة", "help"],
};

const wordOf = (text) => {
  const n = normAr(text);
  return Object.entries(WORDS).find(([, list]) => list.some((w) => normAr(w) === n))?.[0] || null;
};

export const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return "؟";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i >= 3 ? 2 : i ? 1 : 0)} ${units[i]}`;
};

export const fmtDuration = (sec) => {
  let s = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  const parts = [];
  if (d) parts.push(`${d} يوم`);
  if (h) parts.push(`${h} س`);
  if (m || !parts.length) parts.push(`${m} د`);
  return parts.join(" ");
};

const bar = (pct) => {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round(p / 10);
  return "█".repeat(filled) + "░".repeat(10 - filled);
};

const pct = (used, total) => (total > 0 ? (used / total) * 100 : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readMemInfo() {
  try {
    const text = fs.readFileSync("/proc/meminfo", "utf8");
    const get = (key) => {
      const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"));
      return m ? Number(m[1]) * 1024 : null;
    };
    return { total: get("MemTotal"), available: get("MemAvailable"), swapTotal: get("SwapTotal"), swapFree: get("SwapFree") };
  } catch {
    return {};
  }
}

export function memoryInfo() {
  const info = readMemInfo();
  const total = info.total || os.totalmem();
  const available = info.available ?? os.freemem();
  const proc = process.memoryUsage();
  return {
    total,
    available,
    used: total - available,
    swapTotal: info.swapTotal || 0,
    swapUsed: info.swapTotal ? info.swapTotal - (info.swapFree || 0) : 0,
    rss: proc.rss,
    heapUsed: proc.heapUsed,
    heapTotal: proc.heapTotal,
    external: proc.external,
  };
}

const cpuTimes = () =>
  os.cpus().reduce(
    (acc, c) => {
      const t = c.times;
      acc.idle += t.idle;
      acc.total += t.user + t.nice + t.sys + t.idle + t.irq;
      return acc;
    },
    { idle: 0, total: 0 }
  );

export async function cpuInfo(sampleMs = 300) {
  const list = os.cpus();
  const a = cpuTimes();
  await sleep(sampleMs);
  const b = cpuTimes();
  const total = b.total - a.total;
  const idle = b.idle - a.idle;
  return {
    model: list[0]?.model?.trim() || "غير معروف",
    cores: list.length,
    speed: list[0]?.speed || 0,
    usage: total > 0 ? Math.max(0, Math.min(100, (1 - idle / total) * 100)) : null,
    load: os.loadavg(),
  };
}

export async function diskInfo(target = PROJECT_ROOT) {
  try {
    const s = await fs.promises.statfs(target);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { path: target, total, free, used: total - free };
  } catch {
    return null;
  }
}

export function networkInfo() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.internal) continue;
      out.push({ name, address: a.address, v4: a.family === "IPv4" || a.family === 4, mac: a.mac });
    }
  }
  return out;
}

export function detectEnvironment(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const termux = platform === "android" || String(env.PREFIX || "").includes("com.termux");
  let manager = "direct";
  if (env.pm_id !== undefined || env.PM2_USAGE !== undefined) manager = "pm2";
  else if (env.INVOCATION_ID) manager = "systemd";
  else if (env.P_SERVER_UUID) manager = "pterodactyl";
  else if (exists("/.dockerenv")) manager = "docker";
  return { manager, termux, platform };
}

const MANAGER_LABEL = { pm2: "PM2", systemd: "systemd", pterodactyl: "Pterodactyl (لوحة استضافة)", docker: "Docker", direct: "تشغيل مباشر" };

export function osName() {
  if (process.platform === "linux") {
    try {
      const m = fs.readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      if (m) return m[1];
    } catch {}
  }
  return `${os.type()} ${os.release()}`;
}

export async function collectOverview(deps = {}) {
  const env = detectEnvironment(deps.env, deps.platform);
  const [cpu, disk] = await Promise.all([cpuInfo(deps.sampleMs ?? 300), diskInfo(deps.root || PROJECT_ROOT)]);
  return { env, cpu, disk, mem: memoryInfo(), net: networkInfo() };
}

function sectionSystem(env) {
  return [
    `🧩 *النظام:* ${osName()}`,
    `🔧 النواة: ${os.release()} (${os.arch()})`,
    `🏷️ الاسم: ${os.hostname()}`,
    `⏱️ تشغيل الجهاز: ${fmtDuration(os.uptime())}`,
    `📦 البيئة: ${MANAGER_LABEL[env.manager]}${env.termux ? " + Termux" : ""}`,
  ].join("\n");
}

function sectionCpu(cpu) {
  const usage = cpu.usage === null ? "؟" : `${cpu.usage.toFixed(0)}%`;
  return [
    `⚙️ *المعالج:* ${cpu.model}`,
    `🔢 الأنوية: ${cpu.cores}${cpu.speed ? ` — ${cpu.speed}MHz` : ""}`,
    `📈 الاستخدام: ${usage} ${cpu.usage === null ? "" : bar(cpu.usage)}`,
    `📊 الحمل (1/5/15): ${cpu.load.map((l) => l.toFixed(2)).join(" / ")}`,
  ].join("\n");
}

function sectionMemory(mem) {
  const p = pct(mem.used, mem.total);
  const lines = [`🧠 *الرام:* ${fmtBytes(mem.used)} / ${fmtBytes(mem.total)} (${p.toFixed(0)}%) ${bar(p)}`, `✅ المتاح: ${fmtBytes(mem.available)}`];
  if (mem.swapTotal) lines.push(`💱 Swap: ${fmtBytes(mem.swapUsed)} / ${fmtBytes(mem.swapTotal)}`);
  return lines.join("\n");
}

function sectionDisk(disk) {
  if (!disk) return "💾 *القرص:* غير متاح";
  const p = pct(disk.used, disk.total);
  return [`💾 *القرص:* ${fmtBytes(disk.used)} / ${fmtBytes(disk.total)} (${p.toFixed(0)}%) ${bar(p)}`, `🆓 الفاضي: ${fmtBytes(disk.free)}`].join("\n");
}

function sectionNetwork(net) {
  if (!net.length) return "🌐 *الشبكة:* مفيش واجهات خارجية";
  return ["🌐 *الشبكة:*", ...net.slice(0, 8).map((n) => `• ${n.name}: ${n.address}${n.v4 ? "" : " (v6)"}`)].join("\n");
}

function sectionProcess(mem, env) {
  return [
    "🤖 *العملية (البوت)*",
    `🟢 Node ${process.version} — pid ${process.pid}`,
    `⏳ شغالة من: ${fmtDuration(process.uptime())}`,
    `🧠 RSS: ${fmtBytes(mem.rss)} — Heap: ${fmtBytes(mem.heapUsed)} / ${fmtBytes(mem.heapTotal)}`,
    `📂 المسار: ${PROJECT_ROOT}`,
    `🛠️ مدير التشغيل: ${MANAGER_LABEL[env.manager]}`,
  ].join("\n");
}

async function sectionAccounts(getClient) {
  try {
    const client = await getClient();
    const list = await client.listAccounts();
    const items = Array.isArray(list) ? list : list?.accounts || [];
    if (!items.length) return "👥 *الحسابات:* مفيش حسابات";
    const statusOf = (a) => a.worker?.status || a.status || "؟";
    const connected = items.filter((a) => statusOf(a) === "connected").length;
    const lines = [`👥 *الحسابات:* ${items.length} (${connected} متصل)`];
    for (const a of items.slice(0, 15)) {
      const pid = a.worker?.pid || a.pid;
      const restarts = a.worker?.restartCount ?? a.restartCount;
      lines.push(`• ${a.id || a.accountId} — ${statusOf(a)}${pid ? ` — pid ${pid}` : ""}${restarts ? ` — ريستارت ${restarts}` : ""}`);
    }
    if (items.length > 15) lines.push(`… و${items.length - 15} كمان`);
    return lines.join("\n");
  } catch (e) {
    return `👥 *الحسابات:* مقدرتش أوصل للسوبرفايزر (${String(e?.message || e).slice(0, 80)})`;
  }
}

function sectionEnv(env) {
  const keys = ["NODE_ENV", "TZ", "LANG", "DASHBOARD_PORT", "PORT", "HOST"];
  const lines = ["🔎 *البيئة:*", `• المنصة: ${process.platform}/${os.arch()}`, `• مدير التشغيل: ${MANAGER_LABEL[env.manager]}${env.termux ? " (Termux)" : ""}`, `• وضع الحساب: ${process.env.ASTA_WORKER_MODE || "مستقل"}`];
  for (const k of keys) if (process.env[k]) lines.push(`• ${k}=${process.env[k]}`);
  if (process.env.ASTA_RESTART_COMMAND) lines.push("• أمر ريستارت مخصص: مفعّل");
  return lines.join("\n");
}

export async function fetchPublicIp(fetchFn = globalThis.fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetchFn("https://api.ipify.org?format=json", { signal: ctrl.signal });
    const data = await res.json();
    return String(data.ip || "").slice(0, 64) || null;
  } finally {
    clearTimeout(timer);
  }
}

export function tailLogs(count, dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".log") || f.endsWith(".txt"))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (!files.length) return null;
    const file = files[0].f;
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const lines = text
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split("\n")
      .filter((l) => l.trim())
      .slice(-count)
      .map((l) => (l.length > 200 ? l.slice(0, 200) + "…" : l));
    return { file, lines };
  } catch {
    return null;
  }
}

export function planRestart(env = process.env, info = detectEnvironment(env)) {
  if (env.ASTA_RESTART_COMMAND) return { mode: "command", label: "أمر مخصص (ASTA_RESTART_COMMAND)" };
  if (info.manager === "pm2") return { mode: "pm2", label: "PM2" };
  if (info.manager === "systemd") return { mode: "systemd", label: "systemd" };
  if (info.manager === "pterodactyl" || info.manager === "docker") return { mode: "unsupported", label: MANAGER_LABEL[info.manager] };
  return { mode: "respawn", label: "تشغيل نسخة جديدة ثم إيقاف الحالية" };
}

export function planReboot(platform = process.platform, env = process.env) {
  if (platform === "android" || String(env.PREFIX || "").includes("com.termux")) return { ok: false, reason: "Termux/أندرويد مفيهوش ريبوت من التطبيق. اعمل ريستارت للبوت بدله." };
  if (platform === "win32") return { ok: true, attempts: [["shutdown", ["/r", "/t", "5"]]] };
  if (platform === "linux" || platform === "darwin") {
    return { ok: true, attempts: [["reboot", []], ["sudo", ["-n", "reboot"]], ["systemctl", ["reboot"]], ["shutdown", ["-r", "now"]]] };
  }
  return { ok: false, reason: `المنصة ${platform} مش مدعومة للريبوت.` };
}

const cleanWorkerEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^ASTA_(WORKER|ACCOUNT)/.test(k)));

export function createServerCommand({
  getClient = async () => {
    const { createSupervisorClient } = await import("../../dashboard/lib/supervisor-client.js");
    return createSupervisorClient({ projectRoot: PROJECT_ROOT });
  },
  getAudit = async () => {
    try {
      return (await (await import("../../core/security/index.js")).getProtection())?.audit || null;
    } catch {
      return null;
    }
  },
  spawnFn = spawn,
  execFileFn = execFile,
  killFn = (pid, signal) => process.kill(pid, signal),
  exitFn = (code) => process.exit(code),
  env = process.env,
  platform = process.platform,
  now = () => Date.now(),
  logsDir = () => path.join(path.dirname(getAccountDataDir(path.join(process.cwd(), "asta", "data"))), "logs"),
  publicIp = fetchPublicIp,
  collect = collectOverview,
  stopDelayMs = 1500,
} = {}) {
  const pending = new Map();
  const supervised = () => env.ASTA_WORKER_MODE === "supervised";
  const supervisorPid = () => (supervised() ? process.ppid : process.pid);

  function runExec(file, args, timeout = 20_000) {
    return new Promise((resolve) => {
      execFileFn(file, args, { timeout }, (err, stdout, stderr) => resolve({ err, out: String(stdout || ""), errText: String(stderr || err?.message || "") }));
    });
  }

  async function restartViaPm2() {
    const target = env.pm_id !== undefined ? String(env.pm_id) : env.name || "asta-bot";
    const child = spawnFn("pm2", ["restart", target], { detached: true, stdio: "ignore" });
    return await new Promise((resolve) => {
      let settled = false;
      child.on?.("error", (e) => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: `pm2: ${e.message}` });
      });
      setTimeout(() => {
        if (settled) return;
        settled = true;
        child.unref?.();
        resolve({ ok: true });
      }, 800);
    });
  }

  async function restartViaSystemd() {
    const unit = env.ASTA_SERVICE_NAME || "asta-bot";
    for (const [file, args] of [["systemctl", ["restart", unit]], ["sudo", ["-n", "systemctl", "restart", unit]]]) {
      const res = await runExec(file, args, 20_000);
      if (!res.err) return { ok: true };
      if (!/denied|authentication|a password is required|not allowed|Failed to connect/i.test(res.errText) && file === "sudo") {
        return { ok: false, error: res.errText.slice(0, 200) };
      }
    }
    return { ok: false, error: "systemctl مرفوض (البوت شغال بمستخدم من غير صلاحية). إضف قاعدة sudoers أو استخدم ASTA_RESTART_COMMAND." };
  }

  function restartViaCommand() {
    const child = spawnFn("sh", ["-c", String(env.ASTA_RESTART_COMMAND)], { cwd: PROJECT_ROOT, detached: true, stdio: "ignore" });
    child.on?.("error", () => {});
    child.unref?.();
    return { ok: true };
  }

  function restartViaRespawn() {
    const pid = String(supervisorPid());
    const cleanEnv = cleanWorkerEnv(env);
    let child;
    if (platform === "win32") {
      child = spawnFn("cmd", ["/c", `ping -n 8 127.0.0.1 >nul & "${process.execPath}" index.js`], { cwd: PROJECT_ROOT, env: cleanEnv, detached: true, stdio: "ignore", windowsHide: true });
    } else {
      const script = 'i=0; while kill -0 "$1" 2>/dev/null && [ $i -lt 40 ]; do sleep 1; i=$((i+1)); done; shift; exec "$@"';
      child = spawnFn("sh", ["-c", script, "sh", pid, process.execPath, "index.js"], { cwd: PROJECT_ROOT, env: cleanEnv, detached: true, stdio: "ignore" });
    }
    child.on?.("error", () => {});
    child.unref?.();
    return { ok: true, respawned: true };
  }

  function stopSupervisor() {
    setTimeout(() => {
      try {
        if (supervised()) killFn(process.ppid, "SIGTERM");
        else exitFn(0);
      } catch {
        exitFn(0);
      }
    }, stopDelayMs);
  }

  async function restartService() {
    const plan = planRestart(env, detectEnvironment(env, platform));
    if (plan.mode === "unsupported") return { ok: false, plan, error: `على ${plan.label} مينفعش البوت يعيد تشغيل نفسه. استخدم زر Restart من اللوحة، أو حدد ASTA_RESTART_COMMAND.` };
    let res;
    if (plan.mode === "pm2") {
      res = await restartViaPm2();
      if (!res.ok) {
        stopSupervisor();
        res = { ok: true, fallback: true, note: res.error };
      }
    } else if (plan.mode === "systemd") {
      res = await restartViaSystemd();
    } else if (plan.mode === "command") {
      res = restartViaCommand();
    } else {
      res = restartViaRespawn();
      if (res.ok) stopSupervisor();
    }
    return { ...res, plan };
  }

  async function restartAccount() {
    const accountId = env.ASTA_ACCOUNT_ID;
    if (accountId) {
      try {
        const client = await getClient();
        await client.restartAccount(accountId);
        return { ok: true };
      } catch (e) {
        if (!supervised()) return { ok: false, error: String(e?.message || e).slice(0, 160) };
      }
    }
    try {
      if (typeof process.send === "function") process.send("reset");
    } catch {}
    setTimeout(() => exitFn(0), stopDelayMs);
    return { ok: true };
  }

  async function rebootHost() {
    const plan = planReboot(platform, env);
    if (!plan.ok) return { ok: false, error: plan.reason };
    let lastError = "";
    for (const [file, args] of plan.attempts) {
      const res = await runExec(file, args, 15_000);
      if (!res.err) return { ok: true };
      lastError = res.errText.slice(0, 160);
    }
    return { ok: false, error: `مقدرتش أعمل ريبوت (محتاج root): ${lastError}` };
  }

  async function audit(chatId, sender, msg, action, result) {
    try {
      (await getAudit())?.log?.({ type: "server_action", group: chatId, actor: sender?.pn || sender?.lid || msg?.key?.participant, action, result });
    } catch {}
  }

  const keyOf = (chatId, sender, msg) => `${chatId}|${String(sender?.pn || sender?.lid || msg?.key?.participant || "").split("@")[0]}`;

  async function execute({ sock, msg, args, sender }) {
    const chatId = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatId, { text }, { quoted: msg });
    const rest = (args || []).map(String);
    const sub = rest.length ? wordOf(rest[0]) : "overview";
    const key = keyOf(chatId, sender, msg);

    if (sub === "help") return reply(HELP);
    if (!sub) return reply(`❌ مش فاهم "${rest[0]}".\n\n${HELP}`);

    if (sub === "cancel") {
      const had = pending.delete(key);
      return reply(had ? "✅ اتلغى الأمر المعلّق." : "ℹ️ مفيش أمر معلّق.");
    }

    if (sub === "restart" || sub === "reboot") {
      const scope = sub === "reboot" ? "host" : rest[1] && normAr(rest[1]) === normAr("حساب") ? "account" : "service";
      pending.set(key, { scope, expires: now() + CONFIRM_TTL_MS });
      const what = { host: "إعادة تشغيل *الجهاز كله* 🔌", account: "إعادة تشغيل *الحساب ده* بس 🔄", service: "إعادة تشغيل *البوت كله* (كل الحسابات) 🔄" }[scope];
      const extra = scope === "service" ? `\nالطريقة: ${planRestart(env, detectEnvironment(env, platform)).label}` : "";
      return reply(`⚠️ هتعمل ${what}${extra}\n\nللتنفيذ اكتب: \`{prefix}server تأكيد\` (خلال 60 ثانية)\nللإلغاء: \`{prefix}server الغاء\``);
    }

    if (sub === "confirm") {
      const job = pending.get(key);
      pending.delete(key);
      if (!job || job.expires < now()) return reply("ℹ️ مفيش أمر معلّق أو الوقت خلص. اكتب `{prefix}server ريستارت` من جديد.");

      if (job.scope === "account") {
        await reply("🔄 جاري إعادة تشغيل الحساب...");
        await audit(chatId, sender, msg, "restart_account", "requested");
        const res = await restartAccount();
        if (!res.ok) await reply(`❌ فشل: ${res.error}`);
        return;
      }
      if (job.scope === "host") {
        const plan = planReboot(platform, env);
        if (!plan.ok) return reply(`❌ ${plan.reason}`);
        await reply("🔌 جاري إعادة تشغيل الجهاز... هيرجع البوت لوحده لو الخدمة بتشتغل مع الإقلاع.");
        await audit(chatId, sender, msg, "reboot_host", "requested");
        const res = await rebootHost();
        if (!res.ok) await reply(`❌ ${res.error}`);
        return;
      }
      const plan = planRestart(env, detectEnvironment(env, platform));
      if (plan.mode === "unsupported") return reply(`❌ على ${plan.label} مينفعش البوت يعيد تشغيل نفسه. استخدم زر Restart من اللوحة، أو حدد ASTA_RESTART_COMMAND.`);
      await reply(`🔄 جاري إعادة تشغيل البوت كله...\nالطريقة: ${plan.label}\nهيرجع خلال ثواني.`);
      await audit(chatId, sender, msg, "restart_service", plan.mode);
      const res = await restartService();
      if (!res.ok) await reply(`❌ فشل: ${res.error}`);
      return;
    }

    if (sub === "ip") {
      const net = networkInfo();
      let pub = null;
      try {
        pub = await publicIp();
      } catch {}
      return reply([`🌍 *الـ IP العام:* ${pub || "مقدرتش أجيبه"}`, "", sectionNetwork(net)].join("\n"));
    }

    if (sub === "logs") {
      const n = Math.max(1, Math.min(40, Number(rest[1]) || 15));
      const res = tailLogs(n, logsDir());
      if (!res) return reply("📭 مفيش ملفات لوج في فولدر اللوج.");
      const body = res.lines.length ? res.lines.join("\n") : "(فاضي)";
      for (const part of splitText(`📜 *${res.file}* (آخر ${res.lines.length} سطر)\n\n${body}`, 3800)) await reply(part);
      return;
    }

    if (sub === "accounts") return reply(await sectionAccounts(getClient));

    const data = await collect({ env, platform });
    if (sub === "system") return reply(sectionSystem(data.env));
    if (sub === "cpu") return reply(sectionCpu(data.cpu));
    if (sub === "memory") return reply(sectionMemory(data.mem));
    if (sub === "disk") return reply(sectionDisk(data.disk));
    if (sub === "network") return reply(sectionNetwork(data.net));
    if (sub === "process") return reply(sectionProcess(data.mem, data.env));
    if (sub === "env") return reply(sectionEnv(data.env));

    const accounts = await sectionAccounts(getClient);
    const text = [
      "🖥️ *معلومات السيرفر*",
      "━━━━━━━━━━━━━━",
      sectionSystem(data.env),
      "",
      sectionCpu(data.cpu),
      "",
      sectionMemory(data.mem),
      "",
      sectionDisk(data.disk),
      "",
      sectionNetwork(data.net),
      "━━━━━━━━━━━━━━",
      sectionProcess(data.mem, data.env),
      "",
      accounts,
      "",
      "💡 `{prefix}server مساعدة` لباقي الأوامر",
    ].join("\n");
    return reply(text);
  }

  return { execute, _pending: pending };
}

export const { execute } = createServerCommand();

export default { AstaPlugin, execute };
