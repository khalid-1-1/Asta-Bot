import fs from "fs";
import path from "path";
import { resolveDataDir } from "../../dashboard/lib/data-dir.js";
import { listReports } from "../../dashboard/lib/reports-store.js";

import { getDevGroupJid, flushDevEvents } from "../devGroup.js";

const TICK_MS = 10_000;
const SEND_GAP_MS = 1_500;
const MAX_PER_TICK = 10;
const GROUP_RE = /^\d{5,}(-\d+)?@g\.us$/;

export const SOURCE_LABELS = Object.freeze({
  whatsapp: "واتساب",
  web: "الموقع (زائر)",
  "web-user": "الداشبورد (مستخدم)",
});

export const TYPE_LABELS = Object.freeze({
  bug: "مشكلة",
  password: "استعادة كلمة سر",
  other: "أخرى",
});

export const STATUS_LABELS = Object.freeze({
  open: "🟡 مفتوح",
  in_progress: "🔵 جاري",
  resolved: "🟢 تم الحل",
  closed: "⚫ مغلق",
});

export function formatTime(iso) {
  try {
    return new Date(iso).toLocaleString("ar-EG", { timeZone: "Africa/Cairo", dateStyle: "short", timeStyle: "short" });
  } catch {
    return String(iso || "");
  }
}

export function reporterOf(report) {
  const parts = [];
  if (report.username) parts.push(`@${report.username}`);
  if (report.senderNumber) parts.push(`+${report.senderNumber}`);
  if (report.contact && !String(report.contact).startsWith("wa:")) parts.push(report.contact);
  if (report.accountId) parts.push(`بوت: ${report.accountId}`);
  return parts.length ? parts.join(" | ") : "غير معروف";
}

export function formatReportMessage(report) {
  const lines = [
    "📩 *بلاغ جديد*",
    "",
    `🆔 ${report.id}`,
    `📂 النوع: ${TYPE_LABELS[report.type] || report.type}`,
    `🌐 المصدر: ${SOURCE_LABELS[report.source] || report.source}`,
    `👤 من: ${reporterOf(report)}`,
    `🕒 ${formatTime(report.createdAt)}`,
  ];
  if (report.message) lines.push("", report.message);
  return lines.join("\n");
}

export function isValidGroupJid(jid) {
  return typeof jid === "string" && GROUP_RE.test(jid.trim());
}

function readState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return { sent: new Set(Array.isArray(raw.sent) ? raw.sent : []), baselined: Boolean(raw.baselined) };
  } catch {
    return { sent: new Set(), baselined: false };
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ baselined: state.baselined, sent: [...state.sent].slice(-3000) }));
  fs.renameSync(tmp, file);
}

export function createReportForwarder({ getGroupJid, dataDir = resolveDataDir(), tickMs = TICK_MS, sendGapMs = SEND_GAP_MS, log = console } = {}) {
  const stateFile = path.join(dataDir, "report-forward-state.json");
  let sock = null;
  let timer = null;
  let running = false;
  let warnedNoGroup = false;

  async function tick() {
    if (running || !sock) return { sent: 0 };
    const group = getGroupJid();
    if (!isValidGroupJid(group)) {
      if (!warnedNoGroup) {
        warnedNoGroup = true;
        log.warn?.("[Reports] DEV_GROUP_JID is not set in .env - nothing is forwarded.");
      }
      return { sent: 0 };
    }
    running = true;
    let sent = 0;
    try {
      await flushDevEvents(sock, group.trim(), { dataDir });
      const state = readState(stateFile);
      const all = listReports({ limit: 500 }, { dataDir }).reports.slice().reverse();
      if (!state.baselined) {
        for (const r of all) state.sent.add(r.id);
        state.baselined = true;
        writeState(stateFile, state);
        return { sent: 0, baselined: all.length };
      }
      for (const report of all) {
        if (state.sent.has(report.id)) continue;
        if (sent >= MAX_PER_TICK) break;
        const current = sock;
        if (!current) break;
        try {
          await current.sendMessage(group.trim(), { text: formatReportMessage(report) });
        } catch (e) {
          log.warn?.(`[Reports] forwarding failed, will retry: ${e?.message || e}`);
          break;
        }
        state.sent.add(report.id);
        writeState(stateFile, state);
        sent += 1;
        if (sendGapMs > 0) await new Promise((r) => setTimeout(r, sendGapMs));
      }
    } finally {
      running = false;
    }
    return { sent };
  }

  function attach(nextSock) {
    sock = nextSock;
    if (!timer) {
      timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
      if (typeof timer.unref === "function") timer.unref();
    }
    tick().catch(() => {});
  }

  function detach() {
    sock = null;
  }

  function stop() {
    sock = null;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { attach, detach, stop, tick, stateFile };
}

let shared = null;

export async function attachReportForwarder(sock) {
  if (!shared) {
    shared = createReportForwarder({ getGroupJid: getDevGroupJid });
  }
  shared.attach(sock);
}

export function detachReportForwarder() {
  if (shared) shared.detach();
}

export default { createReportForwarder, attachReportForwarder, detachReportForwarder, formatReportMessage };
