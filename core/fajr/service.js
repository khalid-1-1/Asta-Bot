import crypto from "node:crypto";
import { createTransport } from "../buttons/transport.js";
import { ASTA } from "../../utils/astaText.js";
import {
  addDays,
  dateKeyOf,
  formatDateAr,
  isDateKey,
  monthEndOf,
  monthStartOf,
  weekStartOf,
  weekdayOf,
  formatMonthAr,
  formatShortDateAr,
} from "./time.js";
import { METHODS, METHOD_NAMES_AR, inRange } from "./store.js";
import { cleanName, digitsOf, extractIdentity, findMember, kindOf, privateJidOf, registerOnce, resolveMember } from "./registry.js";
import {
  buildDataset,
  compareWeeks,
  dayStats,
  historyRows,
  leaders as computeLeaders,
  lowEngagementCount,
  memberProfile,
  monthlyTrend,
  overview as computeOverview,
  periodSummary,
  weeklyTrend,
} from "./stats.js";
import { dailyFacts, generalFacts, periodFacts, periodRange, previousRange } from "./facts.js";
import { fallbackAnalysis } from "./ai.js";
import { MotivationEngine } from "./motivation.js";
import {
  REGISTER_LABEL,
  REPLY,
  campaignMessage,
  campaignEndStatsText,
  campaignSummaryText,
  closingText,
  dailyMainText,
  endNoticeText,
  historyText,
  leadersText,
  monthlyTrendLines,
  overviewText,
  participantsParts,
  periodText,
  progressFallbackText,
  progressText,
  profileText,
  statusText,
  weeklyTrendLines,
} from "./texts.js";

const BUTTON_PREFIX = "fajr:reg:";
const MAX_OUTBOX_ATTEMPTS = 12;
const AI_MAX_ATTEMPTS = 3;
const round1 = (n) => Math.round(n * 10) / 10;
const maskId = (id) => (id ? `***${String(id).slice(-3)}` : "***");

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class FajrService {
  constructor({ stores, prayer, ai, transport, now = Date.now, log, sleep, sendDelayMs = 1100, tickMs = 15_000 } = {}) {
    this.stores = stores;
    this.prayer = prayer;
    this.ai = ai;
    this.transport = transport || createTransport();
    this.now = now;
    this.log = log || ((level, msg) => console.log(`[FAJR] ${level}: ${msg}`));
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.sendDelayMs = sendDelayMs;
    this.tickMs = tickMs;
    this.sock = null;
    this.timer = null;
    this.ticking = false;
    this.busy = new Set();
    this.inflight = new Set();
    this.sending = new Set();
    this.refreshed = new Set();
    this.seenEvents = new Map();
    this.dmSent = new Map();
    this.metaCache = new Map();
    this.askLimiter = new Map();
    this.motivation = new MotivationEngine({
      stores,
      ai,
      now: (...a) => this.now(...a),
      log: (...a) => this.log(...a),
      getSock: () => this.sock,
      spawn: (name, fn) => this.#spawn(name, fn),
      sendText: (chat, text, opts) => this.#sendMotivation(chat, text, opts),
      groupsReady: (settings) => this.groupsReady(settings),
      totalMembersHint: () => null,
    });
  }

  async #sendMotivation(chat, text, opts = {}) {
    try {
      return await this.sock.sendMessage(chat, { text }, opts.quoted ? { quoted: opts.quoted } : undefined);
    } catch (err) {
      if (err?.data === 429) {
        await this.sleep(2000);
        return this.sock.sendMessage(chat, { text }, opts.quoted ? { quoted: opts.quoted } : undefined);
      }
      throw err;
    }
  }

  async handleGroupChat(args) {
    try {
      return await this.motivation.handleGroupMessage(args);
    } catch (err) {
      this.log("warn", `group chat reply failed: ${err?.message || err}`);
      return { status: "error" };
    }
  }

  attach(sock) {
    this.sock = sock;
    this.metaCache.clear();
    this.#kick();
  }

  detach() {
    this.sock = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log("error", `tick failed: ${e?.message || e}`));
    }, this.tickMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async idle() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  settings() {
    return this.stores.getSettings();
  }

  groupsReady(settings = this.settings()) {
    return Boolean(settings.campaignGroup && settings.adminGroup && settings.campaignGroup !== settings.adminGroup);
  }

  isManagedChat(chatId) {
    const s = this.settings();
    return Boolean(chatId) && (chatId === s.adminGroup || chatId === s.campaignGroup);
  }

  #day(date) {
    return this.stores.state.read().days[date] || null;
  }

  #spawn(name, fn) {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    const p = Promise.resolve()
      .then(fn)
      .catch((e) => this.log("error", `${name} failed: ${e?.message || e}`))
      .finally(() => {
        this.busy.delete(name);
        this.inflight.delete(p);
      });
    this.inflight.add(p);
  }

  #kick() {
    this.#spawn("outbox", () => this.#runOutbox());
    this.#spawn("ai", () => this.#runAi());
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const settings = this.settings();
      if (this.sock && settings.enabled && this.groupsReady(settings)) {
        const now = this.now();
        const today = dateKeyOf(now);
        if (!this.refreshed.has(today)) {
          this.refreshed.add(today);
          await this.prayer.ensure([today], settings, { force: true });
        }
        await this.prayer.ensure([today, addDays(today, 1), addDays(today, 2)], settings);
        const days = this.stores.state.read().days;
        const pending = Object.keys(days).filter((d) => d >= addDays(today, -4) && (days[d].status === "open" || (days[d].status === "closed" && !days[d].reportQueued)));
        const dates = [...new Set([...pending, addDays(today, -1), today])].sort();
        for (const date of dates) await this.#processDay(date, settings, date === today);
      }
      if (this.sock) {
        try {
          this.motivation.recoverInterrupted();
          await this.motivation.tick();
        } catch (err) {
          this.log("warn", `motivation tick failed: ${err?.message || err}`);
        }
        this.#kick();
      }
    } finally {
      this.ticking = false;
    }
  }

  async #processDay(date, settings, isToday) {
    const now = this.now();
    let st = this.#day(date);
    if (st && st.status === "missed") return;
    if (st && st.status === "closed") {
      await this.#queueReports(date);
      return;
    }
    const verified = this.prayer.getVerified(date, settings);
    if (!st) {
      if (!isToday) return;
      if (!verified.ok) {
        this.#noticeOnce(`times:${date}`, "⚠️ *تنبيه حملة الفجر*\nتعذر الحصول على مواقيت موثوقة لهذا اليوم، ولن يُفتح التسجيل تلقائيًا حتى تتوفر المواقيت.");
        return;
      }
      if (!verified.fresh) {
        this.#noticeOnce(`stale:${date}`, `⚠️ *تنبيه حملة الفجر*\nتعذر تحديث المواقيت من الخدمة، وسيتم استخدام آخر مواقيت صحيحة (قبل ${verified.ageDays} يوم) وقد تختلف بدقائق قليلة.`);
      }
      this.stores.state.updateSync((draft) => {
        draft.days[date] = {
          status: "scheduled",
          token: crypto.randomBytes(4).toString("hex"),
          fajr: verified.fajr,
          sunrise: verified.sunrise,
          fajrAt: verified.fajrAt,
          sunriseAt: verified.sunriseAt,
          stale: !verified.fresh,
          createdAt: now,
          messageIds: [],
          sendAttempts: 0,
        };
      });
      st = this.#day(date);
    }
    if (st.status === "scheduled") {
      if (verified.ok && now < st.fajrAt && (verified.fajrAt !== st.fajrAt || verified.sunriseAt !== st.sunriseAt)) {
        this.stores.state.updateSync((draft) => {
          const d = draft.days[date];
          if (d && d.status === "scheduled") {
            d.fajr = verified.fajr;
            d.sunrise = verified.sunrise;
            d.fajrAt = verified.fajrAt;
            d.sunriseAt = verified.sunriseAt;
            d.stale = !verified.fresh;
          }
        });
        st = this.#day(date);
      }
      if (now >= st.sunriseAt) {
        this.stores.state.updateSync((draft) => {
          if (draft.days[date]?.status === "scheduled") {
            draft.days[date].status = "missed";
            draft.days[date].closedAt = now;
          }
        });
        this.log("warn", `campaign day ${date} was not opened before sunrise`);
        this.#noticeOnce(`missed:${date}`, `⚠️ *تنبيه حملة الفجر*\nلم تعمل الحملة يوم ${formatDateAr(date)} لأن البوت كان متوقفًا طوال فترة التسجيل، ولن يصدر تقرير لهذا اليوم.`);
        return;
      }
      if (now >= st.fajrAt) {
        this.stores.state.updateSync((draft) => {
          const d = draft.days[date];
          if (d && d.status === "scheduled") {
            d.status = "open";
            d.openedAt = now;
          }
        });
        await this.#sendCampaign(date, settings);
      }
      return;
    }
    if (st.status === "open") {
      if (now >= st.sunriseAt) {
        await this.#closeDay(date, "sunrise");
        return;
      }
      if (!st.messageIds?.length) await this.#sendCampaign(date, settings);
      if (!st.progressQueued && st.messageIds?.length && now >= this.#progressAt(st)) this.#queueProgress(date, settings);
    }
  }

  #progressAt(st) {
    return Math.max(st.fajrAt + 20 * 60_000, st.sunriseAt - 30 * 60_000);
  }

  #queueProgress(date, settings) {
    if (!settings.ai.enabled || settings.ai.groupMessages === false) return;
    this.stores.state.updateSync((draft) => {
      if (draft.days[date]) draft.days[date].progressQueued = true;
    });
    this.#spawn(`progress:${date}`, () => this.#sendProgress(date));
  }

  async #sendProgress(date) {
    const st = this.#day(date);
    if (!st || st.status !== "open") return;
    const total = await this.#totalMembers();
    const ds = buildDataset(this.stores);
    const stats = dayStats(ds, date, { totalMembers: total });
    const minutesLeft = Math.max(1, Math.round((st.sunriseAt - this.now()) / 60_000));
    const before = ds.days.filter((d) => d < date);
    const prevDay = before.length ? Object.keys(ds.regs[before[before.length - 1]] || {}).length : null;
    const facts = { kind: "progress", registeredSoFar: stats.count, totalMembers: stats.totalMembers, participationRate: stats.rate, minutesLeft, previousDayRegistered: prevDay };
    let text;
    try {
      text = progressText({ body: await this.ai.generate("progress", facts) });
    } catch (err) {
      this.log("warn", `AI progress message fell back to fixed text (${err?.code || err?.message})`);
      text = progressFallbackText({ registered: stats.count, minutesLeft, totalMembers: stats.totalMembers });
    }
    this.enqueue({ key: `progress:${date}`, kind: "progress", date, target: "campaign", parts: [{ text, mentions: [] }] });
  }

  async #sendCampaign(date, settings) {
    if (!this.sock || this.sending.has(date)) return;
    const st = this.#day(date);
    if (!st || st.status !== "open" || st.messageIds?.length) return;
    this.sending.add(date);
    try {
      const line = this.stores.state.read().aiLines[date] || null;
      const times = { fajrAt: st.fajrAt, sunriseAt: st.sunriseAt };
      const botDigits = digitsOf(this.sock.user?.id);
      const privateLink = botDigits ? `https://wa.me/${botDigits}?text=${encodeURIComponent("صليت")}` : null;
      const built = campaignMessage({ dateKey: date, times, aiLine: line, stale: st.stale });
      const view = {
        text: built.text,
        footer: ASTA,
        ...(privateLink ? { ctas: [{ label: REGISTER_LABEL, url: privateLink }] } : {}),
      };
      let sentKey = null;
      let mode = "native";
      try {
        const full = await this.transport.sendNative(this.sock, settings.campaignGroup, view);
        sentKey = full?.key?.id || null;
      } catch (nativeErr) {
        this.log("warn", `native buttons failed, falling back to text: ${nativeErr?.message || nativeErr}`);
        const sent = await this.sock.sendMessage(settings.campaignGroup, { text: built.fallbackText });
        sentKey = sent?.key?.id || null;
        mode = "text";
      }
      this.stores.state.updateSync((draft) => {
        const d = draft.days[date];
        if (!d) return;
        d.messageIds = [...(d.messageIds || []), sentKey || `sent-${this.now()}`];
        d.sentAt = this.now();
        d.sendMode = mode;
        delete d.lastSendError;
      });
      this.log("info", `campaign message sent for ${date} (${mode})`);
    } catch (err) {
      const attempts = (st.sendAttempts || 0) + 1;
      this.stores.state.updateSync((draft) => {
        const d = draft.days[date];
        if (d) {
          d.sendAttempts = attempts;
          d.lastSendError = String(err?.message || err).slice(0, 120);
        }
      });
      if (attempts === 1 || attempts === 4 || attempts % 20 === 0) this.log("error", `campaign message send failed for ${date} (attempt ${attempts}): ${err?.message || err}`);
      if (attempts === 4) {
        this.#noticeOnce(`send:${date}`, "⚠️ *تنبيه حملة الفجر*\nتعذر إرسال رسالة الحملة إلى جروب الحملة، وما زالت المحاولات مستمرة حتى الشروق.");
      }
    } finally {
      this.sending.delete(date);
    }
  }

  async #totalMembers() {
    const settings = this.settings();
    if (!this.sock || !settings.campaignGroup) return null;
    try {
      const meta = await withTimeout(this.sock.groupMetadata(settings.campaignGroup), 8000);
      const bot = new Set([digitsOf(this.sock.user?.id), digitsOf(this.sock.user?.lid)].filter(Boolean));
      const members = (meta?.participants || []).filter((p) => {
        const ids = [p.id, p.lid, p.phoneNumber, p.jid].map(digitsOf).filter(Boolean);
        return !ids.some((d) => bot.has(d));
      });
      return members.length;
    } catch (err) {
      this.log("warn", `could not read campaign group members: ${err?.message || err}`);
      return null;
    }
  }

  async #closeDay(date, reason) {
    const total = await this.#totalMembers();
    this.stores.state.updateSync((draft) => {
      const d = draft.days[date];
      if (!d || d.status !== "open") return;
      d.status = "closed";
      d.closedAt = this.now();
      d.closeReason = reason;
      d.totalMembers = total;
    });
    this.log("info", `campaign day ${date} closed (${reason})`);
    await this.#queueReports(date);
  }

  async #queueReports(date) {
    const st = this.#day(date);
    if (!st || st.status !== "closed" || st.reportQueued) return;
    const settings = this.settings();
    this.enqueue({ key: `campaign-end:${date}`, kind: "campaign-end", date, target: "campaign", parts: this.renderCampaignEndParts(date) });
    const parts = this.renderDailyParts(date);
    this.enqueue({ key: `daily:${date}`, kind: "daily", date, parts });
    if (settings.ai.enabled) this.#createAiJob({ key: `ai:daily:${date}`, kind: "daily", date, after: `daily:${date}` });
    if (settings.ai.enabled && settings.ai.groupMessages !== false) this.#createAiJob({ key: `ai:campaign:${date}`, kind: "campaign", date, after: `campaign-end:${date}`, target: "campaign" });
    this.#queuePeriodic(date, settings);
    this.stores.state.updateSync((draft) => {
      if (draft.days[date]) draft.days[date].reportQueued = true;
    });
  }

  #queuePeriodic(date, settings) {
    const ds = buildDataset(this.stores);
    if (settings.autoWeekly) {
      const lastFriday = addDays(date, -((weekdayOf(date) + 2) % 7));
      const week = periodSummary(ds, weekStartOf(lastFriday), lastFriday);
      if (week.days > 0 && !this.#hasEntry(`weekly:${lastFriday}`)) this.#queuePeriodReport("weekly", lastFriday, settings);
    }
    if (settings.autoMonthly) {
      const ends = [];
      if (date === monthEndOf(date)) ends.push(date);
      ends.push(addDays(monthStartOf(date), -1));
      for (const end of ends) {
        const month = periodSummary(ds, monthStartOf(end), end);
        if (month.days > 0 && !this.#hasEntry(`monthly:${end}`)) this.#queuePeriodReport("monthly", end, settings);
      }
    }
  }

  #queuePeriodReport(kind, endDate, settings) {
    const key = `${kind}:${endDate}`;
    const parts = this.renderPeriodParts(kind, endDate);
    this.enqueue({ key, kind, date: endDate, parts });
    if (settings.ai.enabled) this.#createAiJob({ key: `ai:${key}`, kind, date: endDate, after: key });
  }

  #hasEntry(key) {
    return this.stores.reports.read().entries.some((e) => e.key === key);
  }

  enqueue({ key, kind, date = null, parts, target = "admin" }) {
    let created = null;
    this.stores.reports.updateSync((draft) => {
      if (draft.entries.some((e) => e.key === key)) return;
      created = { id: crypto.randomBytes(6).toString("hex"), key, kind, date, target, parts, partCount: parts.length, sent: 0, attempts: 0, nextAt: 0, status: "pending", createdAt: this.now(), sentAt: null };
      draft.entries.push(created);
      if (draft.entries.length > 500) draft.entries.splice(0, draft.entries.length - 500);
    });
    if (created) this.#kick();
    return created;
  }

  #noticeOnce(key, text) {
    const notices = this.stores.state.read().notices;
    if (notices[key]) return;
    this.stores.state.updateSync((draft) => {
      draft.notices[key] = this.now();
      const keys = Object.keys(draft.notices).sort();
      while (keys.length > 200) delete draft.notices[keys.shift()];
    });
    this.enqueue({ key: `notice:${key}`, kind: "notice", parts: [{ text, mentions: [] }] });
  }

  async #runOutbox() {
    if (!this.sock) return;
    const settings = this.settings();
    const due = this.stores.reports.read().entries.filter((e) => e.status === "pending" && e.nextAt <= this.now());
    let sentAny = false;
    for (const entry of due) {
      const chat = entry.target === "admin" ? settings.adminGroup : entry.target === "campaign" ? settings.campaignGroup : null;
      if (!chat) continue;
      let failed = false;
      for (let i = entry.sent; i < entry.parts.length; i++) {
        const part = entry.parts[i];
        try {
          await this.#sendPart(chat, part);
        } catch (err) {
          failed = true;
          const attempts = entry.attempts + 1;
          const delay = Math.min(15 * 60_000, 20_000 * 2 ** Math.min(attempts - 1, 6));
          this.#updateEntry(entry.id, (e) => {
            e.attempts = attempts;
            e.nextAt = this.now() + delay;
            e.lastError = String(err?.message || err).slice(0, 120);
            if (attempts >= MAX_OUTBOX_ATTEMPTS) e.status = "failed";
          });
          this.log("warn", `outbox ${entry.key} part ${i + 1}/${entry.parts.length} failed (attempt ${attempts})`);
          break;
        }
        this.#updateEntry(entry.id, (e) => {
          e.sent = i + 1;
        });
        entry.sent = i + 1;
        if (i < entry.parts.length - 1 && this.sendDelayMs) await this.sleep(this.sendDelayMs);
      }
      if (!failed) {
        this.#updateEntry(entry.id, (e) => {
          e.status = "sent";
          e.sentAt = this.now();
          e.parts = [];
          delete e.lastError;
        });
        sentAny = true;
      }
    }
    if (sentAny) this.#spawn("ai", () => this.#runAi());
  }

  async #sendPart(chat, part) {
    const content = { text: part.text };
    if (part.mentions?.length) content.mentions = part.mentions;
    try {
      return await this.sock.sendMessage(chat, content);
    } catch (err) {
      if (err?.data === 429) {
        await this.sleep(2000);
        return this.sock.sendMessage(chat, content);
      }
      throw err;
    }
  }

  #updateEntry(id, fn) {
    this.stores.reports.updateSync((draft) => {
      const e = draft.entries.find((x) => x.id === id);
      if (e) fn(e);
    });
  }

  #createAiJob({ key, kind, date, after, target = "admin" }) {
    this.stores.state.updateSync((draft) => {
      if (draft.aiJobs[key]) return;
      draft.aiJobs[key] = { kind, date, after, target, status: "pending", attempts: 0, nextAt: 0, createdAt: this.now() };
      const keys = Object.keys(draft.aiJobs).sort();
      while (keys.length > 200) delete draft.aiJobs[keys.shift()];
    });
  }

  async #runAi() {
    const settings = this.settings();
    if (!this.sock || !settings.ai.enabled) return;
    await this.#prefetchEncouragement(settings);
    const jobs = Object.entries(this.stores.state.read().aiJobs).filter(([, j]) => j.status === "pending" && j.nextAt <= this.now());
    for (const [key, job] of jobs) {
      const entry = this.stores.reports.read().entries.find((e) => e.key === job.after);
      if (!entry) {
        this.#finishJob(key, "dropped");
        continue;
      }
      if (entry.status === "failed") {
        this.#finishJob(key, "dropped");
        continue;
      }
      if (entry.status !== "sent") continue;
      try {
        const text = await this.#generateFor(job);
        if (job.kind === "campaign") {
          this.enqueue({ key: `ai-msg:${key}`, kind: "ai-campaign", date: job.date, target: "campaign", parts: [{ text: campaignSummaryText({ body: text }), mentions: [] }] });
          this.#finishJob(key, "done");
          continue;
        }
        const header = job.kind === "daily" ? "🤖 *Asta Fajr AI — تحليل اليوم*" : job.kind === "weekly" ? "🤖 *Asta Fajr AI — التحليل الأسبوعي*" : "🤖 *Asta Fajr AI — التحليل الشهري*";
        this.enqueue({
          key: `ai-msg:${key}`,
          kind: `ai-${job.kind}`,
          date: job.date,
          parts: [{ text: `${header}\n━━━━━━━━━━━━━━━\n${text}\n\n_تحليل آلي مبني على بيانات الحملة فقط._`, mentions: [] }],
        });
        this.#finishJob(key, "done");
      } catch (err) {
        const attempts = job.attempts + 1;
        const terminal = attempts >= AI_MAX_ATTEMPTS || err?.code === "disabled" || err?.code === "no_key" || err?.code === "no_base_url" || err?.code === "no_model";
        this.stores.state.updateSync((draft) => {
          const j = draft.aiJobs[key];
          if (!j) return;
          j.attempts = attempts;
          j.nextAt = this.now() + 5 * 60_000 * attempts;
          j.lastError = String(err?.code || err?.message || "error").slice(0, 60);
          if (terminal) j.status = "failed";
        });
        this.log("warn", `AI job ${key} failed (${err?.code || err?.message})`);
      }
    }
  }

  #finishJob(key, status) {
    this.stores.state.updateSync((draft) => {
      if (draft.aiJobs[key]) draft.aiJobs[key].status = status;
    });
  }

  async #generateFor(job) {
    const ds = buildDataset(this.stores);
    if (job.kind === "campaign") {
      const total = this.#day(job.date)?.totalMembers ?? null;
      return this.ai.generate("summary", dailyFacts(ds, job.date, { totalMembers: total }));
    }
    if (job.kind === "daily") {
      const total = this.#day(job.date)?.totalMembers ?? null;
      return this.ai.generate("daily", dailyFacts(ds, job.date, { totalMembers: total }));
    }
    return this.ai.generate(job.kind, periodFacts(ds, job.kind, job.date));
  }

  async #prefetchEncouragement(settings) {
    const now = this.now();
    const today = dateKeyOf(now);
    const st = this.#day(today);
    const state = this.stores.state.read();
    if (!st || st.status !== "scheduled" || state.aiLines[today] || state.notices[`ailine:${today}`] >= 2) return;
    if (now < st.fajrAt - 90 * 60_000) return;
    const tries = state.notices[`ailine:${today}`] || 0;
    this.stores.state.updateSync((draft) => {
      draft.notices[`ailine:${today}`] = tries + 1;
    });
    try {
      const recent = Object.values(state.aiLines).slice(-6);
      const line = await this.ai.generate("encourage", { purpose: "رسالة افتتاح حملة صلاة الفجر" }, { recent });
      this.stores.state.updateSync((draft) => {
        draft.aiLines[today] = line;
        const keys = Object.keys(draft.aiLines).sort();
        while (keys.length > 30) delete draft.aiLines[keys.shift()];
      });
    } catch (err) {
      this.log("warn", `AI encouragement skipped (${err?.code || err?.message})`);
    }
  }

  renderDailyParts(date, { live = false } = {}) {
    const ds = buildDataset(this.stores);
    const st = this.#day(date);
    if (!st || !st.openedAt) return [{ text: `ℹ️ لا توجد بيانات حملة ليوم ${formatDateAr(date)}.`, mentions: [] }];
    const total = live || st.totalMembers === undefined ? null : st.totalMembers;
    const stats = dayStats(ds, date, { totalMembers: total });
    const times = { fajrAt: st.fajrAt, sunriseAt: st.sunriseAt };
    const totals = new Map();
    for (const r of stats.rows) totals.set(r.memberId, memberProfile(ds, r.memberId, { asOf: date }).total);
    let main = dailyMainText({ dateKey: date, times, stats, totalMembers: total, stale: st.stale });
    if (st.status === "open") main = `${main}\n\n🟢 التسجيل ما زال مفتوحًا، وهذا تقرير مبدئي.`;
    const parts = [{ text: main, mentions: [] }, ...participantsParts({ rows: stats.rows, members: ds.members, totals })];
    const leaders = computeLeaders(ds, date);
    const lt = leadersText({ leaders, members: ds.members, firstAt: stats.first?.at });
    parts.push({ text: lt.text, mentions: lt.mentions });
    if (st.status !== "open") parts.push({ text: closingText(date), mentions: [] });
    return parts;
  }

  renderCampaignEndParts(date) {
    const ds = buildDataset(this.stores);
    const st = this.#day(date);
    const total = st && st.totalMembers !== undefined ? st.totalMembers : null;
    const stats = dayStats(ds, date, { totalMembers: total });
    const stat = campaignEndStatsText({ dateKey: date, stats, leaders: computeLeaders(ds, date), members: ds.members });
    return [
      { text: endNoticeText(date), mentions: [] },
      { text: stat.text, mentions: stat.mentions },
    ];
  }

  renderPeriodParts(kind, endDate) {
    const ds = buildDataset(this.stores);
    const range = periodRange(kind, endDate);
    const summary = periodSummary(ds, range.from, range.to);
    const prevRange = previousRange(kind, endDate);
    const prev = periodSummary(ds, prevRange.from, prevRange.to);
    const compare = prev.days && summary.days ? { delta: round1(summary.avgPerDay - prev.avgPerDay) } : null;
    const trendLines = kind === "weekly" ? weeklyTrendLines(weeklyTrend(ds, { asOf: endDate, weeks: 4 })) : monthlyTrendLines(monthlyTrend(ds, { asOf: endDate, months: 3 }));
    const title = kind === "weekly" ? `التقرير الأسبوعي (حتى ${formatShortDateAr(endDate)})` : `التقرير الشهري (${formatMonthAr(endDate.slice(0, 7))})`;
    return [{ text: periodText({ title, summary, compare, lowEngagement: lowEngagementCount(ds, { asOf: endDate }), trendLines }), mentions: [] }];
  }

  latestCampaignDate() {
    const ds = buildDataset(this.stores);
    return ds.days[ds.days.length - 1] || null;
  }

  renderOverviewParts() {
    const ds = buildDataset(this.stores);
    const ov = computeOverview(ds);
    return [{ text: overviewText({ overview: ov, compare: compareWeeks(ov.weekly) }), mentions: [] }];
  }

  renderLeadersParts(date) {
    const ds = buildDataset(this.stores);
    const target = date || ds.days[ds.days.length - 1];
    if (!target) return [{ text: "🏆 *المتصدرون*\n━━━━━━━━━━━━━━━\nلا توجد بيانات كافية بعد.", mentions: [] }];
    const stats = dayStats(ds, target);
    const lt = leadersText({ leaders: computeLeaders(ds, target), members: ds.members, firstAt: stats.first?.at });
    return [{ text: lt.text, mentions: lt.mentions }];
  }

  renderHistoryText(limit = 14) {
    return historyText(historyRows(buildDataset(this.stores), limit));
  }

  renderProfile(ids) {
    const member = findMember(this.stores, ids);
    if (!member) return null;
    const ds = buildDataset(this.stores);
    const profile = memberProfile(ds, member.id, {});
    const out = profileText({ member, profile });
    return { text: out.text, mentions: out.mentions };
  }

  renderStatus(prefix) {
    const settings = this.settings();
    const now = this.now();
    const today = dateKeyOf(now);
    const st = this.#day(today);
    const timesInfo = this.prayer.getVerified(today, settings);
    const ds = buildDataset(this.stores);
    let nextEvent = null;
    if (st) {
      if (st.status === "scheduled" && now < st.fajrAt) nextEvent = { label: "بدء التسجيل", at: st.fajrAt };
      else if (st.status === "open") nextEvent = { label: "إغلاق التسجيل", at: st.sunriseAt };
    } else if (timesInfo.ok && now < timesInfo.fajrAt) {
      nextEvent = { label: "بدء التسجيل", at: timesInfo.fajrAt };
    }
    const entries = this.stores.reports.read().entries.filter((e) => e.kind === "daily" && e.status === "sent");
    const lastReport = entries.length ? entries[entries.length - 1].date : null;
    const aiStatus = this.ai.status();
    return statusText({
      settings,
      today: st,
      nextEvent,
      count: dayStats(ds, today).count,
      timesInfo,
      lastReport,
      ai: aiStatus,
      groupsReady: this.groupsReady(settings),
    });
  }

  #askAllowed(actorKey) {
    const last = this.askLimiter.get(actorKey) || 0;
    if (this.now() - last < 20_000) return false;
    this.askLimiter.set(actorKey, this.now());
    if (this.askLimiter.size > 500) this.askLimiter.delete(this.askLimiter.keys().next().value);
    return true;
  }

  async analyze(kind, { actorKey = "anon", question = "" } = {}) {
    if (!this.#askAllowed(actorKey)) return { ok: false, reason: "rate_limited" };
    const ds = buildDataset(this.stores);
    const latest = ds.days[ds.days.length - 1];
    if (!latest) return { ok: false, reason: "no_data" };
    const total = await this.#totalMembers();
    let task = kind;
    let facts;
    if (kind === "daily") facts = dailyFacts(ds, latest, { totalMembers: this.#day(latest)?.totalMembers ?? total });
    else if (kind === "weekly" || kind === "monthly") facts = periodFacts(ds, kind, latest);
    else facts = generalFacts(ds, { totalMembers: total });
    if (kind === "ask") task = "ask";
    try {
      const text = await this.ai.generate(task, facts, { question });
      return { ok: true, text, source: "ai" };
    } catch (err) {
      const fallbackKind = kind === "daily" || kind === "weekly" || kind === "monthly" ? kind : null;
      if (!fallbackKind) return { ok: false, reason: err?.code || "ai_failed" };
      const f = facts;
      const fb = fallbackAnalysis(fallbackKind, fallbackKind === "daily" ? { registered: f.registered, participationRate: f.participationRate, changeVsPreviousDay: f.changeVsPreviousDay, avgLast7: f.averagePreviousDays } : { total: f.total, avgPerDay: f.avgPerDay, deltaVsPrevious: f.deltaVsPrevious });
      return { ok: true, text: fb, source: "fallback", reason: err?.code || "ai_failed" };
    }
  }

  logAdmin({ actor, op, ok = true, detail = "" }) {
    try {
      this.stores.appendAdminLog({ at: this.now(), actor: maskId(actor), op, ok, detail: String(detail).slice(0, 160) });
    } catch (err) {
      this.log("warn", `admin log failed: ${err?.message || err}`);
    }
  }

  enable({ actor }) {
    const settings = this.settings();
    const missing = [];
    if (!settings.campaignGroup) missing.push("جروب الحملة");
    if (!settings.adminGroup) missing.push("جروب الإدارة");
    if (settings.campaignGroup && settings.campaignGroup === settings.adminGroup) return { ok: false, error: "same_group" };
    if (missing.length) return { ok: false, error: "missing", missing };
    if (!inRange(settings.location.latitude, settings.location.longitude)) return { ok: false, error: "bad_location" };
    this.stores.updateSettings({ enabled: true }, { now: this.now(), actor: maskId(actor) });
    this.refreshed.delete(dateKeyOf(this.now()));
    this.logAdmin({ actor, op: "enable" });
    this.#spawn("tick", () => this.tick());
    return { ok: true };
  }

  async disable({ actor }) {
    this.stores.updateSettings({ enabled: false }, { now: this.now() });
    const today = dateKeyOf(this.now());
    const open = Object.entries(this.stores.state.read().days).filter(([, d]) => d.status === "open");
    for (const [date] of open) await this.#closeDay(date, "disabled");
    this.logAdmin({ actor, op: "disable", detail: `closed:${open.length}` });
    return { ok: true, closed: open.map(([d]) => d), today };
  }

  setGroup(kind, chatId, { actor }) {
    if (!/^\d+(-\d+)?@g\.us$/.test(String(chatId || ""))) return { ok: false, error: "not_group" };
    const settings = this.settings();
    const other = kind === "campaign" ? settings.adminGroup : settings.campaignGroup;
    if (other && other === chatId) return { ok: false, error: "same_group" };
    this.stores.updateSettings(kind === "campaign" ? { campaignGroup: chatId } : { adminGroup: chatId }, { now: this.now() });
    this.metaCache.delete(chatId);
    this.logAdmin({ actor, op: kind === "campaign" ? "set_campaign_group" : "set_admin_group", detail: maskId(digitsOf(chatId)) });
    return { ok: true };
  }

  setLocation({ latitude, longitude, name }, { actor }) {
    if (!inRange(latitude, longitude)) return { ok: false, error: "bad_location" };
    const patch = { latitude, longitude };
    if (name) patch.name = name;
    this.stores.updateSettings({ location: patch }, { now: this.now() });
    this.#invalidateTimes();
    this.logAdmin({ actor, op: "set_location", detail: `${latitude},${longitude}` });
    return { ok: true };
  }

  resetLocation({ actor }) {
    this.stores.settingsStore.updateSync((draft) => {
      delete draft.overrides.location;
    });
    this.#invalidateTimes();
    this.logAdmin({ actor, op: "reset_location" });
    return { ok: true };
  }

  setMethod(method, { actor }) {
    if (!Object.prototype.hasOwnProperty.call(METHODS, method)) return { ok: false, error: "bad_method" };
    this.stores.updateSettings({ method }, { now: this.now() });
    this.#invalidateTimes();
    this.logAdmin({ actor, op: "set_method", detail: `${method} ${METHOD_NAMES_AR[method] || ""}` });
    return { ok: true };
  }

  #invalidateTimes() {
    const today = dateKeyOf(this.now());
    this.prayer.clearFor([today, addDays(today, 1), addDays(today, 2)]);
    this.refreshed.delete(today);
    this.#spawn("tick", () => this.tick());
  }

  setAi(patch, { actor }) {
    this.stores.updateSettings({ ai: patch }, { now: this.now() });
    this.logAdmin({ actor, op: "set_ai", detail: JSON.stringify({ ...patch }).slice(0, 100) });
    return { ok: true };
  }

  setAuto(kind, on, { actor }) {
    this.stores.updateSettings(kind === "weekly" ? { autoWeekly: on } : { autoMonthly: on }, { now: this.now() });
    this.logAdmin({ actor, op: `auto_${kind}`, detail: on ? "on" : "off" });
    return { ok: true };
  }

  resendDaily(date, { actor }) {
    const st = this.#day(date);
    if (!st || !st.openedAt) return { ok: false, error: "no_data" };
    const parts = this.renderDailyParts(date);
    const created = this.enqueue({ key: `daily:${date}:resend:${this.now()}`, kind: "daily", date, parts });
    this.logAdmin({ actor, op: "resend_daily", detail: date });
    return { ok: Boolean(created), parts: parts.length };
  }

  resetSystem({ actor }) {
    this.stores.resetSettings();
    this.stores.state.updateSync(() => ({ days: {}, aiLines: {}, aiJobs: {}, notices: {} }));
    this.refreshed.clear();
    this.logAdmin({ actor, op: "reset_system" });
    return { ok: true };
  }

  wipeAll({ actor }) {
    const backup = this.stores.backupTo(`wipe-${this.now()}`);
    this.stores.resetSettings();
    this.stores.state.updateSync(() => ({ days: {}, aiLines: {}, aiJobs: {}, notices: {} }));
    this.stores.registrations.updateSync(() => ({ days: {} }));
    this.stores.participants.updateSync(() => ({ seq: 0, members: {}, index: {} }));
    this.stores.reports.updateSync(() => ({ entries: [] }));
    this.refreshed.clear();
    this.logAdmin({ actor, op: "wipe_all" });
    return { ok: true, backup };
  }

  adminLogTail(n = 10) {
    return this.stores.adminLog.read().entries.slice(-n);
  }

  async isAdminMember(identity) {
    return Boolean(await this.findGroupParticipant(this.settings().adminGroup, identity));
  }

  async findGroupParticipant(groupId, identity) {
    if (!this.sock || !groupId) return null;
    const wanted = [identity.pn, identity.lid].filter(Boolean);
    if (!wanted.length) return null;
    const cached = this.metaCache.get(groupId);
    let meta = cached && this.now() - cached.at < 60_000 ? cached.meta : null;
    if (!meta) {
      try {
        meta = await withTimeout(this.sock.groupMetadata(groupId), 8000);
        this.metaCache.set(groupId, { at: this.now(), meta });
      } catch {
        return null;
      }
    }
    for (const p of meta?.participants || []) {
      const ids = [p.id, p.lid, p.phoneNumber, p.jid].map(digitsOf).filter(Boolean);
      if (ids.some((d) => wanted.includes(d))) return p;
    }
    return null;
  }

  #rememberEvent(eventId) {
    if (!eventId) return false;
    if (this.seenEvents.has(eventId)) return true;
    this.seenEvents.set(eventId, this.now());
    if (this.seenEvents.size > 5000) {
      const oldest = this.seenEvents.keys().next().value;
      this.seenEvents.delete(oldest);
    }
    return false;
  }

  parsePress(pressId) {
    if (typeof pressId !== "string" || !pressId.startsWith(BUTTON_PREFIX)) return null;
    const rest = pressId.slice(BUTTON_PREFIX.length);
    const [date, token, extra] = rest.split(":");
    if (extra !== undefined || !isDateKey(date) || !/^[0-9a-f]{8}$/.test(token || "")) return null;
    return { date, token };
  }

  attemptRegistration({ chatId, identity, date, token, quotedId, eventId, via }) {
    const settings = this.settings();
    if (!settings.enabled || !settings.campaignGroup) return { status: "disabled" };
    if (chatId !== settings.campaignGroup) return { status: "wrong_chat" };
    const now = this.now();
    const targetDate = date || dateKeyOf(now);
    const st = this.#day(targetDate);
    if (!st) return { status: date ? "stale" : "not_open" };
    if (token && st.token !== token) return { status: "stale" };
    if (quotedId && st.messageIds?.length && !st.messageIds.includes(quotedId)) return { status: "stale" };
    if (this.#rememberEvent(eventId)) return { status: "ignored" };
    if (st.status === "scheduled" || now < st.fajrAt) return { status: "not_open" };
    if (st.status !== "open" || now >= st.sunriseAt) return { status: "closed" };
    const member = resolveMember(this.stores, identity, now);
    if (!member) return { status: "bad_identity" };
    const outcome = registerOnce(this.stores, { date: targetDate, memberId: member.id, now, via });
    return { status: outcome.status, order: outcome.order, member, date: targetDate };
  }

  async handlePress({ sock, msg, chatId, press }) {
    if (msg?.key?.fromMe) return { status: "ignored" };
    const parsed = this.parsePress(press?.id);
    if (!parsed) return { status: "bad_button" };
    const identity = extractIdentity(msg);
    const result = this.attemptRegistration({
      chatId,
      identity,
      date: parsed.date,
      token: parsed.token,
      quotedId: press.quotedId || null,
      eventId: msg.key?.id ? `${chatId}:${msg.key.id}` : null,
      via: "button",
    });
    await this.#reply(sock || this.sock, result, identity);
    return result;
  }

  async handleCommandRegistration({ sock, msg, chatId }) {
    if (msg?.key?.fromMe) return { status: "ignored" };
    const identity = extractIdentity(msg);
    const result = this.attemptRegistration({
      chatId,
      identity,
      eventId: msg.key?.id ? `${chatId}:${msg.key.id}` : null,
      via: "command",
    });
    await this.#reply(sock || this.sock, result, identity);
    if (result.status === "registered" || result.status === "duplicate") {
      try {
        await (sock || this.sock).sendMessage(chatId, { delete: msg.key });
      } catch {
        return result;
      }
    }
    return result;
  }

  async handlePrivateRegistration({ sock, msg, identity }) {
    if (msg?.key?.fromMe) return { status: "ignored" };
    const target = sock || this.sock;
    const chat = msg?.key?.remoteJid;
    if (!target || !chat || chat.endsWith("@g.us")) return { status: "ignored" };
    const base = { pn: identity?.pn || "", lid: identity?.lid || "", name: cleanName(identity?.name || msg?.pushName) };
    const remoteKind = kindOf(chat);
    if (remoteKind && !base[remoteKind]) base[remoteKind] = digitsOf(chat);
    const settings = this.settings();
    let result;
    if (!settings.enabled || !settings.campaignGroup) {
      result = { status: "disabled" };
    } else {
      const participant = await this.findGroupParticipant(settings.campaignGroup, base);
      if (!participant) {
        result = { status: "not_member" };
      } else {
        const full = { ...base };
        for (const jid of [participant.id, participant.lid, participant.phoneNumber, participant.jid]) {
          const kind = kindOf(jid);
          const d = digitsOf(jid);
          if (kind && d && !full[kind]) full[kind] = d;
        }
        result = this.attemptRegistration({
          chatId: settings.campaignGroup,
          identity: full,
          eventId: msg.key?.id ? `private:${msg.key.id}` : null,
          via: "private",
        });
      }
    }
    await this.#replyDirect(target, chat, result);
    return result;
  }

  async #replyDirect(sock, chat, result) {
    let text = null;
    if (result.status === "registered") text = REPLY.registered(result.date, result.order);
    else if (result.status === "duplicate") text = REPLY.duplicate(result.date);
    else if (result.status === "closed") text = REPLY.closed;
    else if (result.status === "not_open") text = REPLY.notOpen;
    else if (result.status === "stale") text = REPLY.stale;
    else if (result.status === "not_member") text = REPLY.notMember;
    else if (result.status === "disabled") text = REPLY.disabled;
    else if (result.status !== "ignored") text = REPLY.unavailable;
    if (!text) return;
    try {
      await sock.sendMessage(chat, { text });
    } catch (err) {
      this.log("warn", `private registration reply failed: ${err?.message || err}`);
    }
  }

  async #reply(sock, result, identity) {
    if (!sock) return;
    const member = result.member || findMember(this.stores, [identity.pn, identity.lid]);
    const jid = privateJidOf(member || identity);
    if (!jid) return;
    let text = null;
    if (result.status === "registered") text = REPLY.registered(result.date, result.order);
    else if (result.status === "duplicate") {
      const k = `${result.date}:${member?.id}`;
      if (!this.dmSent.has(k)) {
        this.dmSent.set(k, 1);
        if (this.dmSent.size > 2000) this.dmSent.delete(this.dmSent.keys().next().value);
        text = REPLY.duplicate(result.date);
      }
    } else if (result.status === "closed") text = REPLY.closed;
    else if (result.status === "not_open") text = REPLY.notOpen;
    else if (result.status === "stale") text = REPLY.stale;
    if (!text) return;
    try {
      await sock.sendMessage(jid, { text });
    } catch (err) {
      this.log("warn", `private confirmation failed: ${err?.message || err}`);
    }
  }
}

export default FajrService;
