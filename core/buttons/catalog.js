import permissions from "../../handlers/permissions.js";
import { getBotName, getBotType } from "../../handlers/botInfo.js";

const norm = (s) => String(s || "").replace(/[إأآ]/g, "ا").trim();

const SECTION_META = new Map([
  ["العاب", { name: "الألعاب", icon: "🎮" }],
  ["ترفيه", { name: "الترفيه", icon: "🎭" }],
  ["ادوات", { name: "الأدوات", icon: "🛠" }],
  ["جروب", { name: "أوامر الجروبات", icon: "👥" }],
  ["حماية", { name: "الحماية", icon: "🛡" }],
  ["اعدادات", { name: "الإعدادات", icon: "⚙️" }],
  ["المكتبة الصوتية", { name: "المكتبة الصوتية", icon: "🎧" }],
  ["النقابات", { name: "النقابات", icon: "🏰" }],
  ["النخبة", { name: "أوامر النخبة", icon: "💎" }],
  ["المطورين", { name: "أوامر المطورين", icon: "👨‍💻" }],
  ["الزرف", { name: "الزرف", icon: "💀" }],
]);

const sortAr = (list, primaryOf) => [...list].sort((a, b) => String(primaryOf(a)).localeCompare(String(primaryOf(b)), "ar"));

export function needsInput(handler) {
  if (handler?.needsInput === true) return true;
  const usage = String(handler?.usage || "");
  return /[<\[@]/.test(usage);
}

export function isSensitive(handler) {
  const level = String(handler?.requiredLevel || "").toLowerCase();
  return handler?.lock === "on" || handler?.dev === "on" || level === "owner" || level === "developer" || norm(handler?.category) === "الزرف";
}

const NO_PREFIX_COMMANDS = new Set(["المطور"]);

export function displayCommand(prefix, name) {
  return NO_PREFIX_COMMANDS.has(norm(name)) ? name : `${prefix}${name}`;
}

export function availableHandlers(menuData, perm) {
  return menuData.getVisibleHandlers();
}

export function buildSections(menuData, perm) {
  const visible = availableHandlers(menuData, perm);
  const byCategory = new Map();
  for (const h of visible) {
    const key = norm(h.category) || "اخرى";
    if (!byCategory.has(key)) byCategory.set(key, { raw: h.category, handlers: [] });
    byCategory.get(key).handlers.push(h);
  }

  const sections = [];
  const known = [...SECTION_META.keys()].filter((k) => byCategory.has(k));
  const extra = [...byCategory.keys()].filter((k) => !SECTION_META.has(k));
  for (const key of [...known, ...extra]) {
    const meta = SECTION_META.get(key) || { name: byCategory.get(key).raw || key, icon: "📦" };
    sections.push({ id: `c:${key}`, name: meta.name, icon: meta.icon, handlers: byCategory.get(key).handlers });
  }

  const owner = visible.filter((h) => menuData.permissionLabel(h) === "Owner");
  if (owner.length) sections.push({ id: "v:owner", name: "أوامر المالك", icon: "🔒", handlers: owner });
  return sections;
}

const BRAND_TOP = "✧━── ❝ 𝑨𝑺𝑻𝑨 𝑩𝑶𝑻 ❞ ──━✧";
const BRAND_BOTTOM = "✧━── ❝ 𝑲𝒉𝒂𝒍𝒊𝒅 𝐯1 ❞ ──━✧";
const BODY_LIMIT = 3500;

function tierSummary(handlers) {
  const s = statsFromHandlers(handlers);
  return [`👤 عادي: ${s.basic}`, s.elite ? `💎 نخبة: ${s.elite}` : null, s.owner ? `🔐 أونر: ${s.owner}` : null, s.botOwner ? `👑 مالك البوت: ${s.botOwner}` : null, s.developer ? `👨‍💻 مطور: ${s.developer}` : null].filter(Boolean).join("  •  ");
}

const trimBody = (text) => (text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT - 1)}…` : text);

function levelOfPerm(perm) {
  return Number.isInteger(perm?.senderLevel) ? perm.senderLevel : permissions.resolveSenderLevel(perm || {});
}

function statsFromHandlers(handlers) {
  const stats = { total: 0, basic: 0, elite: 0, owner: 0, botOwner: 0, developer: 0 };
  for (const h of handlers) {
    stats.total++;
    const l = permissions.requiredLevelOf(h);
    if (l >= permissions.LEVELS.DEVELOPER) stats.developer++;
    else if (l === permissions.LEVELS.BOT_OWNER) stats.botOwner++;
    else if (l === permissions.LEVELS.OWNER) stats.owner++;
    else if (l === permissions.LEVELS.ELITE) stats.elite++;
    else stats.basic++;
  }
  return stats;
}

function mainText(menuData, perm, sections) {
  const level = levelOfPerm(perm);
  const stats = statsFromHandlers(availableHandlers(menuData, { ...perm, senderLevel: level }));
  const lines = [
    BRAND_TOP,
    `نوع البوت : ${getBotType()}`,
    `اسم البوت : ${getBotName()}`,
    `الرتبة : ${permissions.levelLabel(level)}`,
    `✅️ إجمالي عدد الأوامر : ${stats.total}`,
    `🛡 عدد أوامر النخبة: ${stats.elite}`,
    `🔐 عدد أوامر الأونر: ${stats.owner}`,
    `👑 عدد أوامر المطور: ${stats.developer}`,
    `👑 عدد أوامر مالك البوت: ${stats.botOwner}`,
  ];
  const head = lines.slice(0, 4).join("\n\n");
  const counts = lines.slice(4).join("\n\n");
  return trimBody(
    [
      head,
      counts,
      sections.length ? "✍️ اختر من الأزرار الموجودة بالأسفل لاستعراض فئات الأوامر، واضغط على الفئة التي تريدها للوصول إلى أوامرها." : "❗ لا توجد أوامر متاحة لك حاليًا.",
      "لمعرفة معلومات المطور اكتب ( المطور ).\n\nللمساعدة بأمر أو فئة معيّنة اكتب ( {prefix}مساعدة <اسم الأمر - اسم الفئة> ).\n\nلتنصيب بوت لرقمك اكتب ( {prefix}تنصيب <رقمك بكود الدولة> ).",
      BRAND_BOTTOM,
    ].join("\n\n"),
  );
}

export function registerCatalog(engine, { menuData, launchers = {} } = {}) {
  engine.registerScreen("main", async (ctx) => {
    const sections = buildSections(menuData, ctx.perm);
    return {
      body: mainText(menuData, ctx.perm, sections),
      listTitle: "الفئات",
      listButton: "📂 الفئات",
      cta: ctx.card?.cta || null,
      items: sections.map((s) => ({
        label: `${s.icon} ${s.name}`,
        description: `${s.handlers.length} أمر`,
        action: { t: "screen", id: "section", params: { id: s.id } },
      })),
      nav: { close: true },
    };
  });

  engine.registerScreen("section", async (ctx, params) => {
    const sections = buildSections(menuData, ctx.perm);
    const section = sections.find((s) => s.id === params.id);
    if (!section) {
      return { body: `${BRAND_TOP}\n\n🚫 هذا القسم غير متاح لك حاليًا.`, nav: { home: true, close: true } };
    }
    const handlers = sortAr(section.handlers, (h) => menuData.primaryCommandOf(h));
    return {
      body: trimBody([BRAND_TOP, `📂 *الفئة:* ${section.icon} ${section.name}\n🔢 *عدد الأوامر:* ${handlers.length}\n${tierSummary(handlers)}`, "👇 *اختار أمر من الأزرار لعرض وصفه وطريقة استخدامه.*", BRAND_BOTTOM].join("\n\n")),
      listTitle: "الأوامر",
      listButton: "📋 الأوامر",
      items: handlers.map((h) => ({
        label: `${menuData.primaryCommandOf(h)}${menuData.statusSuffix(h)}`,
        description: [menuData.permissionLabel(h) !== "User" ? menuData.permissionTitle?.(h) : "", h.description].filter(Boolean).join(" • "),
        action: { t: "screen", id: "command", params: { cmd: menuData.primaryCommandOf(h) } },
      })),
      nav: { back: true, home: true, close: true },
    };
  });

  engine.registerScreen("command", async (ctx, params) => {
    const handler = menuData.findHandlerByCommand(params.cmd);
    if (!handler || !menuData.isVisibleTo(handler)) {
      return { body: `${BRAND_TOP}\n\n🚫 هذا الأمر غير متاح حاليًا.`, nav: { back: true, home: true, close: true } };
    }
    const primary = menuData.primaryCommandOf(handler);
    const extra = [];
    if (handler.usage) extra.push(`📌 *الاستخدام:* ${NO_PREFIX_COMMANDS.has(norm(primary)) ? "" : ctx.prefix}${handler.usage}`);
    else extra.push(`📌 *الاستخدام:* ${displayCommand(ctx.prefix, primary)}`);
    extra.push(`🛡 *الصلاحية:* ${menuData.permissionTitle?.(handler) || menuData.permissionLabel(handler)}`);

    let buttons;
    const launcher = launchers[primary];
    if (!menuData.canRunBy(handler, ctx.perm)) {
      buttons = [];
      extra.push("🔒 التنفيذ محتاج صلاحية أعلى.");
    } else if (typeof launcher === "function") {
      buttons = launcher({ handler, prefix: ctx.prefix });
    } else if (needsInput(handler)) {
      buttons = [{ label: "✍️ إدخال وتنفيذ", action: { t: "input", command: primary, prompt: `اكتب المدخلات المطلوبة للأمر.\n${handler.usage ? `📌 ${ctx.prefix}${handler.usage}` : ""}`.trim() } }];
    } else {
      buttons = [{ label: "▶ تنفيذ", action: { t: "cmd", command: primary, confirm: isSensitive(handler), label: primary } }];
    }

    return {
      body: trimBody([BRAND_TOP, menuData.formatCommandLine(handler), extra.join("\n"), BRAND_BOTTOM].join("\n\n")),
      buttons,
      nav: { back: true, home: true, close: true },
    };
  });
}

export default { displayCommand, availableHandlers, registerCatalog, buildSections, needsInput, isSensitive };
