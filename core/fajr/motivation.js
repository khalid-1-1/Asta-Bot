import crypto from "node:crypto";
import { SKIP, isTooSimilar } from "./ai.js";
import { addDays, cairoToUtc, clockOf, dateKeyOf, formatShortDateAr, weekdayNameAr } from "./time.js";
import { buildDataset, dayStats, overview } from "./stats.js";

const SLOT_WINDOW_MS = 3 * 60 * 60_000;
const SEND_ATTEMPTS = 4;
const HALT_AFTER = 5;
const REPLY_COOLDOWN_MS = 5 * 60_000;
const SLOT_NAMES = ["morning", "afternoon", "evening"];
const SLOT_LABELS_AR = { morning: "الصباح", afternoon: "العصر", evening: "المساء" };

const TOPIC_WORDS = ["فجر", "الفجر", "حملة", "الحملة", "صلاة", "صلي", "صليت", "سجل", "تسجيل", "بكرة", "بكره", "غدا", "غدًا", "الصبح", "شروق", "المداومة", "طاعة", "تشجيع", "منبه", "اصحى", "أصحى", "صحيان", "نوم"];

export const FALLBACK_BANK = Object.freeze({
  morning: [
    "صباح الخير يا شباب ☀️ يوم جديد وفرصة جديدة، وخلونا نشد الهمة لفجر بكرة وكل واحد يشجع أخوه على الخير.",
    "أول اليوم بركة، ومن دلوقتي ننوي نصحى لفجر بكرة. مين معانا؟ 🤍",
    "رحلة المحافظة على الفجر محتاجة استمرار، مش مجرد بداية قوية. خطوة النهارده تسهّل خطوة بكرة.",
    "يا شباب، الاستمرار أهم من الكمال. كل يوم نبدأه بالفجر هو مكسب كبير لينا كلنا.",
    "نهاركم سعيد وطاعة بإذن الله. خلونا نبدأ يومنا بدعوة إن ربنا يعيننا على فجر بكرة 🌿",
    "لو يوم فاتنا، بكرة فرصة جديدة نبدأ فيها من تاني، والباب مفتوح دايمًا. وإحنا مع بعض 💛",
  ],
  afternoon: [
    "العصر جه ونص اليوم عدّى 🌤️ نرتب نومنا النهارده شوية عشان فجر بكرة يبقى أسهل علينا كلنا.",
    "ذكّروا بعض بالخير يا شباب: مين هيضبط منبهه من دلوقتي؟ وكل واحد ينادي على صاحبه 😊",
    "أحلى حاجة في الحملة إننا بنشجع بعض. ابعت لصاحبك كلمة حلوة النهارده وشجعه لفجر بكرة.",
    "الاستمرار سر النجاح، حتى لو الخطوة صغيرة. خلونا ننوي من دلوقتي لبكرة 🤍",
    "عايزين نشوف نشاط أكبر في حملة بكرة، وكل واحد يكون سبب في تشجيع غيره.",
    "اللي بيحافظ على الفجر بيبدأ يومه بنور. مين معانا بكرة؟ 🌅",
  ],
  evening: [
    "مساء الخير يا شباب 🌙 قبل ما ننام، نظبط المنبه وننوي فجر بكرة، ونشجع بعض على الخير ❤️",
    "يا شباب، عايزين نشد الهمة لبكرة، وكل واحد يشجع أخوه على الخير ❤️",
    "قبل النوم: نية صادقة ومنبه مضبوط ودعوة إن ربنا يعيننا. ونتقابل على الفجر بإذن الله 🤍",
    "مين معانا بكرة؟ خلونا نبدأ يومنا بطاعة ونشجع بعض.",
    "حتى لو يوم فاتنا، بكرة فرصة جديدة نبدأ فيها من تاني. تصبحوا على خير ونور 🌙",
    "نختم يومنا بالدعاء ونبدأ بكرة بالفجر. وشاركونا بكرة إن شاء الله، كل واحد وهمته 💛",
  ],
});

function hashPick(seed, size) {
  const h = crypto.createHash("sha1").update(seed).digest();
  return h.readUInt32BE(0) % size;
}

export function pickFallback(slotName, seed, recent) {
  const bank = FALLBACK_BANK[slotName] || FALLBACK_BANK.evening;
  const start = hashPick(seed, bank.length);
  for (let i = 0; i < bank.length; i++) {
    const text = bank[(start + i) % bank.length];
    if (!recent.includes(text)) return text;
  }
  return bank[start];
}

export function slotKey(date, clock) {
  return `${date}@${clock}`;
}

export function slotInstants(date, times) {
  return times.map((clock, index) => ({ index, clock, name: SLOT_NAMES[index], key: slotKey(date, clock), at: cairoToUtc(date, clock) }));
}

export function slotDue(slot, now) {
  return now >= slot.at && now < slot.at + SLOT_WINDOW_MS;
}

const digitsOnly = (v) => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "");

export class MotivationEngine {
  constructor({ stores, ai, now = Date.now, log = () => {}, getSock, spawn, sendText, groupsReady, totalMembersHint }) {
    this.stores = stores;
    this.ai = ai;
    this.now = now;
    this.log = log;
    this.getSock = getSock;
    this.spawn = spawn;
    this.sendText = sendText;
    this.groupsReady = groupsReady;
    this.totalMembersHint = totalMembersHint || (() => null);
    this.cooldowns = new Map();
    this.inFlight = new Set();
  }

  state() {
    return this.stores.state.read().motivation;
  }

  update(fn) {
    this.stores.state.updateSync((draft) => fn(draft.motivation));
  }

  config(settings = this.stores.getSettings()) {
    const m = settings.ai.motivation;
    return { enabled: settings.ai.enabled && settings.ai.groupMessages !== false && m.enabled, times: m.times, replyLimit: m.replyLimit };
  }

  active(settings = this.stores.getSettings()) {
    return Boolean(this.getSock() && settings.enabled && this.groupsReady(settings) && this.config(settings).enabled && !this.state().halted);
  }

  recentTexts(limit = 10) {
    return this.state().history.filter((h) => h.status === "sent" || h.status === "unknown").slice(-limit).map((h) => h.text);
  }

  nextSlot(now = this.now()) {
    const settings = this.stores.getSettings();
    const times = settings.ai.motivation.times;
    const today = dateKeyOf(now);
    for (const date of [today, addDays(today, 1)]) {
      for (const slot of slotInstants(date, times)) {
        if (slot.at + SLOT_WINDOW_MS > now && !this.state().jobs[slot.key]) return { ...slot, date };
      }
    }
    return null;
  }

  buildFacts(slot, now = this.now()) {
    const today = dateKeyOf(now);
    const facts = {
      kind: "motivation",
      slot: slot.name,
      slotLabel: SLOT_LABELS_AR[slot.name],
      dayName: weekdayNameAr(today),
      tomorrowName: weekdayNameAr(addDays(today, 1)),
      isFriday: weekdayNameAr(today) === "الجمعة",
    };
    try {
      const ds = buildDataset(this.stores);
      if (ds.days.length) {
        const last = ds.days[ds.days.length - 1];
        const total = this.stores.state.read().days[last]?.totalMembers ?? this.totalMembersHint();
        const day = dayStats(ds, last, { totalMembers: total });
        const ov = overview(ds, { asOf: last });
        const before = ds.days.filter((d) => d < last);
        const prev = before.length ? Object.keys(ds.regs[before[before.length - 1]] || {}).length : null;
        let streak = 0;
        for (let d = last, i = ds.days.length - 1; i >= 0 && ds.days[i] === d; i--, d = addDays(d, -1)) streak++;
        facts.latestCampaign = {
          date: formatShortDateAr(last),
          registered: day.count,
          totalMembers: day.totalMembers,
          participationRate: day.rate,
          changeVsPreviousDay: prev === null ? null : day.count - prev,
        };
        facts.consecutiveCampaignDays = streak;
        facts.campaignDays = ov.campaignDays;
        facts.weeklyAverage = ov.weeklyAvg ?? null;
        facts.monthlyAverage = ov.monthlyAvg ?? null;
      }
    } catch (err) {
      this.log("warn", `motivation facts skipped (${err?.message || err})`);
    }
    return facts;
  }

  async compose(slot, { forPreview = false } = {}) {
    const facts = this.buildFacts(slot);
    const recent = this.recentTexts();
    const settings = this.stores.getSettings();
    if (settings.ai.enabled) {
      try {
        const text = await this.ai.generate("motivation", facts, { recent });
        if (text && text !== SKIP && !isTooSimilar(text, recent)) return { text, source: "ai", facts };
        if (text && text !== SKIP) this.log("info", "motivation AI text was too similar to a recent one, fixed text used");
      } catch (err) {
        this.log("warn", `motivation AI failed, fixed text used (${err?.code || err?.message})`);
        if (!forPreview) this.noteError(`ai:${err?.code || err?.message}`);
      }
    }
    return { text: pickFallback(slot.name, `${slot.key}`, recent), source: "fallback", facts };
  }

  noteError(reason) {
    const at = this.now();
    this.update((m) => {
      m.errors.push({ at, reason: String(reason).slice(0, 160) });
      if (m.errors.length > 40) m.errors.splice(0, m.errors.length - 40);
      m.lastErrorAt = at;
    });
  }

  async tick() {
    if (!this.active()) return;
    const settings = this.stores.getSettings();
    const now = this.now();
    const today = dateKeyOf(now);
    const slots = slotInstants(today, settings.ai.motivation.times);
    this.pruneJobs(today);
    for (const slot of slots) {
      const job = this.state().jobs[slot.key];
      if (!job) {
        if (!slotDue(slot, now)) {
          if (now >= slot.at + SLOT_WINDOW_MS) this.markSkipped(slot);
          continue;
        }
        let claimed = false;
        this.update((m) => {
          if (m.jobs[slot.key]) return;
          m.jobs[slot.key] = { status: "pending", attempts: 0, nextAt: 0, createdAt: now, slot: slot.name };
          claimed = true;
        });
        if (!claimed) continue;
      } else if (job.status !== "pending" || job.nextAt > now || !slotDue(slot, now)) {
        if (job.status === "pending" && now >= slot.at + SLOT_WINDOW_MS) this.update((m) => { if (m.jobs[slot.key]?.status === "pending") m.jobs[slot.key].status = "expired"; });
        continue;
      }
      this.spawn(`motivation:${slot.key}`, () => this.run(slot));
    }
  }

  markSkipped(slot) {
    this.update((m) => {
      if (!m.jobs[slot.key]) m.jobs[slot.key] = { status: "skipped", attempts: 0, nextAt: 0, createdAt: this.now(), slot: slot.name };
    });
  }

  pruneJobs(today) {
    const keep = addDays(today, -3);
    const stale = Object.keys(this.state().jobs).filter((k) => k.slice(0, 10) < keep);
    if (!stale.length) return;
    this.update((m) => {
      for (const k of stale) delete m.jobs[k];
    });
  }

  async run(slot) {
    if (this.inFlight.has(slot.key)) return;
    this.inFlight.add(slot.key);
    try {
      const settings = this.stores.getSettings();
      const job = this.state().jobs[slot.key];
      if (!job || job.status !== "pending" || !this.active(settings)) return;
      const composed = await this.compose(slot);
      let claimed = false;
      this.update((m) => {
        const j = m.jobs[slot.key];
        if (j && j.status === "pending") {
          j.status = "sending";
          j.attempts += 1;
          j.startedAt = this.now();
          claimed = true;
        }
      });
      if (!claimed) return;
      try {
        const sent = await this.sendText(settings.campaignGroup, composed.text);
        const id = sent?.key?.id || null;
        const at = this.now();
        this.update((m) => {
          m.jobs[slot.key].status = "sent";
          m.jobs[slot.key].sentAt = at;
          if (id) m.sentIds.push(id);
          if (m.sentIds.length > 40) m.sentIds.splice(0, m.sentIds.length - 40);
          m.history.push({ at, slot: slot.name, key: slot.key, text: composed.text, source: composed.source, status: "sent", id });
          if (m.history.length > 60) m.history.splice(0, m.history.length - 60);
          m.lastSuccessAt = at;
          m.failures = 0;
        });
        this.log("info", `motivation message sent (${slot.key}, ${composed.source})`);
      } catch (err) {
        this.onSendFailure(slot, err);
      }
    } finally {
      this.inFlight.delete(slot.key);
    }
  }

  onSendFailure(slot, err) {
    const at = this.now();
    const reason = String(err?.message || err).slice(0, 140);
    let halted = false;
    this.update((m) => {
      const j = m.jobs[slot.key];
      if (!j) return;
      j.lastError = reason;
      if (j.attempts >= SEND_ATTEMPTS) {
        j.status = "failed";
      } else {
        j.status = "pending";
        j.nextAt = at + Math.min(10 * 60_000, 30_000 * 2 ** (j.attempts - 1));
      }
      m.errors.push({ at, reason: `send:${reason}` });
      if (m.errors.length > 40) m.errors.splice(0, m.errors.length - 40);
      m.lastErrorAt = at;
      if (j.status === "failed") {
        m.failures += 1;
        if (m.failures >= HALT_AFTER) {
          m.halted = { at, reason: `send:${reason}` };
          halted = true;
        }
      }
    });
    this.log("warn", `motivation send failed (${slot.key}): ${reason}`);
    if (halted) this.log("error", "motivation messages halted after repeated failures");
  }

  recoverInterrupted() {
    const now = this.now();
    this.update((m) => {
      for (const [key, job] of Object.entries(m.jobs)) {
        if (job.status === "sending" && now - (job.startedAt || 0) > 2 * 60_000) {
          job.status = "unknown";
          m.history.push({ at: now, slot: job.slot, key, text: "", source: "unknown", status: "unknown", id: null });
        }
      }
    });
  }

  resume() {
    this.update((m) => {
      m.halted = null;
      m.failures = 0;
    });
    this.ai.resume();
  }

  setEnabled(on) {
    this.stores.updateSettings({ ai: { motivation: { enabled: Boolean(on) } } }, { now: this.now() });
  }

  setTimes(times) {
    this.stores.updateSettings({ ai: { motivation: { times } } }, { now: this.now() });
  }

  status() {
    const settings = this.stores.getSettings();
    const m = this.state();
    const next = this.nextSlot();
    return {
      enabled: settings.ai.motivation.enabled,
      effective: this.config(settings).enabled,
      times: settings.ai.motivation.times,
      replyLimit: settings.ai.motivation.replyLimit,
      halted: m.halted,
      failures: m.failures,
      lastSuccessAt: m.lastSuccessAt,
      lastErrorAt: m.lastErrorAt,
      next: next ? { at: next.at, clock: next.clock, date: next.date } : null,
      repliesToday: m.replies[dateKeyOf(this.now())] || 0,
    };
  }

  historyRows(limit = 8) {
    return this.state().history.slice(-limit).reverse();
  }

  errorRows(limit = 8) {
    return this.state().errors.slice(-limit).reverse();
  }

  async preview() {
    const slot = this.nextSlot() || slotInstants(dateKeyOf(this.now()), this.stores.getSettings().ai.motivation.times)[0];
    const composed = await this.compose(slot, { forPreview: true });
    return { slot, ...composed };
  }

  async test() {
    const slot = slotInstants(dateKeyOf(this.now()), this.stores.getSettings().ai.motivation.times)[2];
    this.ai.resume();
    const settings = this.stores.getSettings();
    if (!settings.ai.enabled) return { ok: false, reason: "ai_disabled" };
    try {
      const facts = this.buildFacts(slot);
      const text = await this.ai.generate("motivation", facts, { recent: this.recentTexts() });
      return { ok: true, text, source: "ai" };
    } catch (err) {
      return { ok: false, reason: err?.code || err?.message || "failed", detail: err?.detail || null };
    }
  }

  mentionsBot(msg, ids) {
    const ctx = msg?.message?.extendedTextMessage?.contextInfo || msg?.message?.conversation?.contextInfo || {};
    const mentioned = (ctx.mentionedJid || []).map(digitsOnly);
    return ids.some((id) => id && mentioned.includes(id));
  }

  isReplyToAi(msg) {
    const ctx = msg?.message?.extendedTextMessage?.contextInfo || {};
    return Boolean(ctx.stanzaId) && this.state().sentIds.includes(ctx.stanzaId);
  }

  looksOnTopic(text) {
    const t = String(text || "");
    return TOPIC_WORDS.some((w) => t.includes(w)) || /[?؟]/.test(t);
  }

  async handleGroupMessage({ msg, chatId, text, identity, botIds }) {
    const settings = this.stores.getSettings();
    const cfg = this.config(settings);
    if (!cfg.enabled || !settings.enabled || chatId !== settings.campaignGroup || this.state().halted) return { status: "off" };
    if (msg?.key?.fromMe) return { status: "ignored" };
    const clean = String(text || "").trim();
    if (clean.length < 2 || clean.length > 300 || /https?:\/\/|www\./i.test(clean)) return { status: "ignored" };
    const replyToAi = this.isReplyToAi(msg);
    const mention = this.mentionsBot(msg, botIds);
    if (!replyToAi && !(mention && this.looksOnTopic(clean))) return { status: "ignored" };
    const eventId = `${chatId}:${msg.key?.id || ""}`;
    if (!msg.key?.id || this.state().handled.includes(eventId)) return { status: "duplicate" };
    const date = dateKeyOf(this.now());
    const used = this.state().replies[date] || 0;
    if (used >= cfg.replyLimit) return { status: "limit" };
    const who = digitsOnly(identity?.lid || identity?.pn || msg.key?.participant);
    const last = this.cooldowns.get(who) || 0;
    if (who && this.now() - last < REPLY_COOLDOWN_MS) return { status: "cooldown" };
    let reserved = false;
    this.update((m) => {
      if (m.handled.includes(eventId)) return;
      if ((m.replies[date] || 0) >= cfg.replyLimit) return;
      m.handled.push(eventId);
      if (m.handled.length > 300) m.handled.splice(0, m.handled.length - 300);
      m.replies[date] = (m.replies[date] || 0) + 1;
      for (const k of Object.keys(m.replies)) if (k < addDays(date, -7)) delete m.replies[k];
      reserved = true;
    });
    if (!reserved) return { status: "duplicate" };
    if (who) {
      this.cooldowns.set(who, this.now());
      if (this.cooldowns.size > 500) this.cooldowns.delete(this.cooldowns.keys().next().value);
    }
    const releaseQuota = () => this.update((m) => { m.replies[date] = Math.max(0, (m.replies[date] || 1) - 1); });
    let text2;
    try {
      const facts = this.buildFacts({ name: SLOT_NAMES[2] });
      facts.kind = "chat";
      text2 = await this.ai.generate("chat", facts, { question: clean, recent: this.recentTexts(6) });
    } catch (err) {
      releaseQuota();
      this.noteError(`chat:${err?.code || err?.message}`);
      return { status: "ai_failed" };
    }
    if (text2 === SKIP || !text2) {
      releaseQuota();
      return { status: "skipped" };
    }
    try {
      await this.sendText(chatId, text2, { quoted: msg });
    } catch (err) {
      releaseQuota();
      this.noteError(`chat_send:${err?.message || err}`);
      return { status: "send_failed" };
    }
    const at = this.now();
    this.update((m) => {
      m.history.push({ at, slot: "reply", key: eventId, text: text2, source: "ai", status: "sent", id: null });
      if (m.history.length > 60) m.history.splice(0, m.history.length - 60);
      m.lastSuccessAt = at;
    });
    return { status: "replied", text: text2 };
  }
}

export { clockOf };
export default { MotivationEngine, slotInstants, slotDue, slotKey, pickFallback, FALLBACK_BANK };
