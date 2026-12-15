import { request as httpRequest, describeError } from "../../utils/http.js";

export const PROVIDER_DEFAULTS = Object.freeze({
  deepseek: { keyEnv: "DEEPSEEK_API_KEY", baseEnv: "DEEPSEEK_BASE_URL", base: "https://api.deepseek.com", model: "deepseek-flash", modelEnv: "DEEPSEEK_MODEL" },
  groq: { keyEnv: "GROQ_API_KEY", baseEnv: "GROQ_BASE_URL", base: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  openai: { keyEnv: "OPENAI_API_KEY", baseEnv: "OPENAI_BASE_URL", base: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  custom: { keyEnv: "FAJR_AI_API_KEY", baseEnv: "FAJR_AI_BASE_URL", base: "", model: "" },
});

export function resolveConfig(aiSettings, env = process.env) {
  const provider = PROVIDER_DEFAULTS[aiSettings?.provider] ? aiSettings.provider : "deepseek";
  const def = PROVIDER_DEFAULTS[provider];
  const key = String(env[def.keyEnv] || "").trim();
  const base = String(env[def.baseEnv] || def.base || "").trim().replace(/\/+$/, "");
  const model = String(aiSettings?.model || env.FAJR_AI_MODEL || (def.modelEnv ? env[def.modelEnv] : "") || def.model || "").trim();
  if (!key) return { ok: false, provider, model, reason: "no_key" };
  if (!base) return { ok: false, provider, model, reason: "no_base_url" };
  if (!model) return { ok: false, provider, model, reason: "no_model" };
  return { ok: true, provider, model, base, key };
}

const SYSTEM_PROMPT = [
  "أنت Asta Fajr AI، مساعد حملة صلاة الفجر داخل واتساب.",
  "قواعدك الإلزامية:",
  "1) المصدر الوحيد للأرقام والتواريخ هو بيانات JSON المرفقة. لا تخترع أي رقم أو اسم أو تاريخ، ولا تحسب أرقامًا جديدة؛ استخدم الأرقام كما وردت تمامًا.",
  "2) عدم التسجيل لا يعني عدم الصلاة، ولا تلمّح إلى ذلك أبدًا.",
  "3) اللغة محترمة ودينية ومشجعة، دون لوم أو إحراج أو تشهير بأحد.",
  "4) لا تذكر أسماء أشخاص ولا أرقام هواتف ولا روابط.",
  "5) اكتب بالعربية الواضحة المختصرة، بدون عناوين ماركداون، وبرموز تعبيرية قليلة.",
  "6) لا تصدر فتاوى ولا أحكامًا شرعية جديدة.",
  "7) إذا لم تكفِ البيانات للإجابة فقل ذلك بوضوح.",
].join("\n");

const TASKS = {
  daily: "اكتب تحليلًا لنتائج اليوم في خمسة أسطر كحد أقصى: ملخص النتائج، مقارنة باليوم السابق وبالأيام السابقة، ملاحظة عن الانتظام، أبرز تحسن إن وُجد، واقتراحًا تشجيعيًا للحملة القادمة.",
  weekly: "اكتب ملخصًا أسبوعيًا في ستة أسطر كحد أقصى: أداء الأسبوع، مقارنته بالأسبوع السابق، أفضل وأقل يوم، اتجاه المشاركة، واقتراحًا لزيادة الالتزام.",
  monthly: "اكتب ملخصًا شهريًا في ثمانية أسطر كحد أقصى: أداء الشهر، مقارنته بالشهر السابق، اتجاه المشاركة عبر الأسابيع، أبرز التحسينات، واقتراحات لزيادة الالتزام.",
  suggestions: "قدّم من ثلاثة إلى خمسة اقتراحات عملية ومحددة لتحسين الحملة وزيادة الالتزام، مبنية على البيانات فقط، ولا تُلقِ اللوم على أحد.",
  ask: "أجب عن سؤال مشرف الحملة اعتمادًا على البيانات المرفقة فقط، بإيجاز. إن لم تجد الإجابة في البيانات فقل ذلك.",
  progress: "اكتب رسالة قصيرة (ثلاثة إلى أربعة أسطر) موجهة لأعضاء جروب الحملة قبل إغلاق التسجيل بقليل: اذكر عدد من سجّلوا حتى الآن والوقت المتبقي بالدقائق، ثم حفّز بلطف من لم يسجّل بعد ليسجّل قبل الشروق، دون أي لوم أو إحراج.",
  summary: "اكتب رسالة موجهة لأعضاء جروب الحملة بعد انتهاء التسجيل في ستة أسطر كحد أقصى: اذكر عدد المشاركين ونسبة المشاركة إن توفرت، وقارن باليوم السابق إن توفر، واشكر المشاركين، ثم حفّز الجميع بلطف على فجر الغد، دون أي لوم أو إحراج.",
  encourage: "اكتب رسالة تشجيعية قصيرة جدًا (جملة أو جملتان وبحد أقصى 200 حرف) تُقرأ في بداية حملة الفجر، بدون أي أرقام وبدون أسماء، وبصياغة مختلفة عن الرسائل السابقة المرفقة.",
};

const PERSONA = [
  "شخصيتك في رسائل الجروب: أخ مصري ودود ومهذب من أهل الجروب، تتكلم بلهجة مصرية بسيطة وقريبة من القلب، مشجع ومتفائل وخفيف الظل بلا مبالغة.",
  "نوّع الصياغة والافتتاحيات في كل مرة ولا تكرر جملة سبق إرسالها (انظر الرسائل السابقة المرفقة).",
  "استخدم رمزًا تعبيريًا واحدًا أو اثنين على الأكثر.",
  "لا تتكلم كنظام تنبيهات آلي، ولا تحرج أحدًا ولا تلوم أحدًا على عدم التسجيل، ولا تعتبر عدم التسجيل دليلًا على ترك الصلاة.",
  "اذكر الأرقام فقط إن وُجدت في البيانات المرفقة بنفس قيمتها، وإن لم تتوفر بيانات فلا تذكر أي أرقام.",
  "لا تذكر أسماء أو أرقام هواتف أو روابط أو منشن.",
].join("\n");

const TASKS_GROUP = {
  motivation: "اكتب رسالة تحفيزية واحدة قصيرة (سطر إلى ثلاثة أسطر وبحد أقصى 320 حرفًا) لجروب حملة الفجر تشجّع الأعضاء على المداومة والمشاركة غدًا ويشجّع كل واحد أخاه على الخير. وقت الرسالة وطبيعة اليوم في البيانات (slot و dayName و isFriday). يمكنك أن تنهيها بسؤال خفيف يزيد التفاعل. إن توفرت بيانات الحملة في facts فاستخدم منها ما يناسب دون اختراع أي رقم.",
  chat: "رد على رسالة عضو في جروب الحملة بإيجاز (سطر إلى ثلاثة أسطر وبحد أقصى 280 حرفًا) وبنفس روح الحملة، وشجّعه على المشاركة غدًا. إن كانت رسالته بعيدة عن الحملة والفجر والمداومة على الطاعة فاكتب كلمة SKIP فقط دون أي شيء آخر. لا تصدر فتاوى.",
};

const BLAME = ["كسول", "كسالى", "مقصر", "تقاعس", "فاشل", "تاركي الصلاة", "لا يصلون", "لم يصلوا", "ما صلوا", "تهاون"];

export const SKIP = Symbol.for("fajr.ai.skip");

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";

export function normalizeDigits(text) {
  return String(text).replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
}

function numbersIn(text) {
  return (normalizeDigits(text).match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(",", "."));
}

export function collectAllowedNumbers(value, set = new Set()) {
  if (value === null || value === undefined) return set;
  if (typeof value === "number" && Number.isFinite(value)) {
    set.add(String(value));
    set.add(String(Math.abs(value)));
    if (Number.isInteger(value)) set.add(String(Math.abs(value)));
    return set;
  }
  if (typeof value === "string") {
    for (const n of numbersIn(value)) set.add(n);
    return set;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectAllowedNumbers(v, set);
    return set;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) collectAllowedNumbers(v, set);
  }
  return set;
}

export function cleanAnswer(raw) {
  return String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/\*\*(.+?)\*\*/gs, "*$1*")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function validateOutput(text, { kind, allowedNumbers, maxChars = 1400 }) {
  const t = cleanAnswer(text);
  if (!t) return { ok: false, reason: "empty" };
  if (t.length > maxChars) return { ok: false, reason: "too_long" };
  if (/@|https?:\/\/|www\./i.test(t)) return { ok: false, reason: "contains_mention_or_link" };
  if (!/[\u0600-\u06FF]/.test(t)) return { ok: false, reason: "not_arabic" };
  if (BLAME.some((w) => t.includes(w))) return { ok: false, reason: "blame_language" };
  const nums = numbersIn(t);
  if (kind === "encourage") {
    if (nums.length) return { ok: false, reason: "numbers_not_allowed" };
    return { ok: true, text: t };
  }
  for (const n of nums) {
    if (!allowedNumbers.has(n) && !allowedNumbers.has(String(Number(n)))) return { ok: false, reason: `unknown_number:${n}` };
  }
  return { ok: true, text: t };
}

const tokens = (t) => new Set(cleanAnswer(t).replace(/[^\u0600-\u06FF\s]/g, " ").split(/\s+/).filter((w) => w.length > 2));

export function similarity(a, b) {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.min(x.size, y.size);
}

export function isTooSimilar(text, previous, threshold = 0.6) {
  return previous.some((p) => similarity(text, p) >= threshold);
}

export function fallbackAnalysis(kind, facts) {
  const lines = [];
  if (kind === "daily") {
    lines.push(`📌 سجّل اليوم ${facts.registered} من المشاركين${facts.participationRate !== null && facts.participationRate !== undefined ? ` بنسبة مشاركة ${facts.participationRate}%` : ""}.`);
    if (facts.changeVsPreviousDay !== null && facts.changeVsPreviousDay !== undefined) {
      const d = facts.changeVsPreviousDay;
      lines.push(d > 0 ? `🔼 زاد العدد ${d} عن اليوم السابق.` : d < 0 ? `🔽 قلّ العدد ${Math.abs(d)} عن اليوم السابق.` : "➖ العدد مماثل لليوم السابق.");
    }
    if (facts.avgLast7 !== null && facts.avgLast7 !== undefined) lines.push(`📊 متوسط آخر الأيام: ${facts.avgLast7}.`);
    lines.push("🤍 نسأل الله أن يبارك في المحافظين ويعين الجميع على المداومة.");
  } else if (kind === "weekly" || kind === "monthly") {
    lines.push(`📌 إجمالي التسجيلات في الفترة: ${facts.total}، بمتوسط ${facts.avgPerDay} يوميًا.`);
    if (facts.deltaVsPrevious !== null && facts.deltaVsPrevious !== undefined) {
      const d = facts.deltaVsPrevious;
      lines.push(d > 0 ? `🔼 تحسّن المتوسط بمقدار ${d} عن الفترة السابقة.` : d < 0 ? `🔽 انخفض المتوسط بمقدار ${Math.abs(d)} عن الفترة السابقة.` : "➖ المتوسط مماثل للفترة السابقة.");
    }
    lines.push("🤍 المداومة على القليل خير من الانقطاع عن الكثير.");
  } else {
    lines.push("تعذر إنشاء رد بالذكاء الاصطناعي الآن، جرّب مرة أخرى لاحقًا.");
  }
  return lines.join("\n");
}

export class FajrAI {
  constructor({ stores, request = httpRequest, now = Date.now, getSettings, env = process.env, log = () => {} } = {}) {
    this.stores = stores;
    this.request = request;
    this.now = now;
    this.getSettings = getSettings;
    this.env = env;
    this.log = log;
    this.failures = 0;
    this.pausedUntil = 0;
    this.lastError = null;
  }

  resume() {
    this.failures = 0;
    this.pausedUntil = 0;
  }

  config() {
    return resolveConfig(this.getSettings().ai, this.env);
  }

  status() {
    const settings = this.getSettings();
    const cfg = this.config();
    return {
      enabled: settings.ai.enabled,
      configured: cfg.ok,
      provider: cfg.provider,
      model: cfg.model,
      paused: this.pausedUntil > this.now(),
      lastError: this.lastError,
      groupMessages: settings.ai.groupMessages !== false,
      reason: cfg.ok ? null : cfg.reason,
    };
  }

  #log(entry) {
    try {
      this.stores.appendAiLog({ at: this.now(), ...entry });
    } catch {
      return;
    }
  }

  async #complete(system, user, { kind, maxTokens = 700, timeoutMs = 25_000, temperature }) {
    const settings = this.getSettings();
    if (!settings.ai.enabled) throw Object.assign(new Error("ai_disabled"), { code: "disabled" });
    if (this.pausedUntil > this.now()) throw Object.assign(new Error("ai_paused"), { code: "paused" });
    const cfg = this.config();
    if (!cfg.ok) throw Object.assign(new Error(`ai_${cfg.reason}`), { code: cfg.reason });
    const started = this.now();
    try {
      const { data } = await this.request(`${cfg.base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({
          model: cfg.model,
          temperature: temperature ?? 0.6,
          max_tokens: maxTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        timeoutMs,
      });
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) throw new Error("empty_completion");
      this.failures = 0;
      this.lastError = null;
      return { content, provider: cfg.provider, model: cfg.model, ms: this.now() - started };
    } catch (err) {
      this.failures += 1;
      if (this.failures >= 3) this.pausedUntil = this.now() + 10 * 60_000;
      const reason = describeError(err);
      this.lastError = String(reason).slice(0, 120);
      this.#log({ kind, status: "error", provider: cfg.provider, model: cfg.model, error: String(reason).slice(0, 160) });
      throw Object.assign(new Error("ai_request_failed"), { code: "request_failed", detail: reason });
    }
  }

  async generate(kind, facts, { question = "", recent = [] } = {}) {
    const isGroupKind = Object.prototype.hasOwnProperty.call(TASKS_GROUP, kind);
    const task = isGroupKind ? TASKS_GROUP[kind] : TASKS[kind];
    if (!task) throw new Error("unknown_ai_task");
    const payload = { facts };
    if (question) payload.question = String(question).slice(0, 400);
    if (recent.length) payload.recentMessages = recent.slice(-8);
    const user = `${task}\n\nالبيانات (JSON):\n${JSON.stringify(payload)}`;
    const allowed = collectAllowedNumbers(facts);
    if (question) for (const n of numbersIn(question)) allowed.add(n);
    const maxTokens = kind === "encourage" ? 120 : kind === "progress" ? 400 : isGroupKind ? 220 : 700;
    const result = await this.#complete(isGroupKind ? `${SYSTEM_PROMPT}\n${PERSONA}` : SYSTEM_PROMPT, user, { kind, maxTokens, temperature: isGroupKind ? 0.95 : undefined });
    if (kind === "chat" && /^\s*skip\s*$/i.test(cleanAnswer(result.content))) {
      this.#log({ kind, status: "skipped", provider: result.provider, model: result.model, ms: result.ms });
      return SKIP;
    }
    const verdict = validateOutput(result.content, {
      kind,
      allowedNumbers: allowed,
      maxChars: kind === "encourage" ? 220 : kind === "progress" ? 700 : isGroupKind ? 360 : 1400,
    });
    if (!verdict.ok) {
      this.#log({ kind, status: "rejected", provider: result.provider, model: result.model, reason: verdict.reason, ms: result.ms });
      throw Object.assign(new Error("ai_output_rejected"), { code: "rejected", detail: verdict.reason });
    }
    this.#log({ kind, status: "ok", provider: result.provider, model: result.model, chars: verdict.text.length, ms: result.ms });
    return verdict.text;
  }
}

export default { SKIP, similarity, isTooSimilar, FajrAI, resolveConfig, validateOutput, fallbackAnalysis, collectAllowedNumbers, PROVIDER_DEFAULTS, cleanAnswer };
