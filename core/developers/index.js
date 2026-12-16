/**
 * core/developers/index.js
 * -----------------------------------------------------------------------
 * كارت المطورين: مصدر واحد للنص والمنشن والزراير.
 *
 * أمر «المطور» (plugins/المطورين/Owner.js) وكل أوامر الزرف
 * (plugins/الزرف/*) بيبعتوا نفس الكارت بالظبط من هنا، عشان مفيش نسختين
 * من الكارت تفرّق عن بعض مع الوقت.
 *
 * بيانات المطورين نفسها جاية من مركز المطورين في اللوحة
 * (dashboard/data/developers.json عن طريق dashboard/lib/developers.js)،
 * والمنشن بيتبني من رقم الواتساب المسجّل لكل مطور: <digits>@s.whatsapp.net.
 *
 * لو الرقم اللي في الملف هو الرقم الافتراضي اللي جاي مع الكود (مش رقم
 * حقيقي)، بنستخدم رقم صاحب البوت من .env (DEV_NUMBERS) بدل ما نمنشن رقم
 * غريب، ولو مفيش أرقام في .env السطر بينزل من غير منشن.
 */
import { DEFAULT_DEVELOPERS, loadDevelopers } from "../../dashboard/lib/developers.js";
import developer from "../../handlers/developer.js";
import { buildCard as buildAstaCard, loadChannel } from "../buttons/card.js";
import { createTransport } from "../buttons/transport.js";

export const DEFAULT_SITE = "https://khalid-hisham.vercel.app/";
export const DEFAULT_DASHBOARD = "https://astabot.indevs.in/";
export const CARD_FOOTER = "Asta";

// الأرقام الافتراضية اللي جاية مع الكود - مش أرقام مطورين حقيقية.
const PLACEHOLDER_NUMBERS = new Set(
  DEFAULT_DEVELOPERS.map((d) => String(d?.whatsapp ?? "").replace(/\D/g, "")).filter(Boolean)
);

const digitsOf = (value) => String(value ?? "").replace(/\D/g, "");

/** لينك اللوحة: PUBLIC_URL لو متظبّط في .env، وإلا الدومين الرسمي. */
export function dashboardUrl(env = process.env) {
  const raw = String(env?.PUBLIC_URL || "").trim();
  if (!raw) return DEFAULT_DASHBOARD;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** أرقام صاحب البوت/المطورين من .env (نفس مصدر handlers/developer.js). */
export function ownerNumbers() {
  return developer.getDeveloperNumbers().map(digitsOf).filter(Boolean);
}

/** أول لينك في بيانات المطورين شكله موقع شخصي، وإلا الموقع الرسمي. */
export function siteUrl(developers = loadDevelopers()) {
  for (const d of developers) {
    const hit = (d?.links || []).find(
      (l) => /portfolio|website|site|موقع/i.test(String(l?.label || "")) && /^https?:\/\//i.test(String(l?.url || ""))
    );
    if (hit) return hit.url;
  }
  return DEFAULT_SITE;
}

/**
 * صفوف الكارت: اسم + الاسم المستعار + رقم المنشن لكل مطور.
 * الرقم الافتراضي اللي جاي مع الكود بيتعامل معاملة «مفيش رقم».
 */
export function developerRows(developers = loadDevelopers(), owners = ownerNumbers()) {
  const rows = (Array.isArray(developers) ? developers : [])
    .filter((d) => d && (d.name || d.alias))
    .map((d) => ({ name: d.name || "", alias: d.alias || "", digits: digitsOf(d.whatsapp) }));

  const used = new Set(rows.map((r) => r.digits).filter((d) => d && !PLACEHOLDER_NUMBERS.has(d)));
  rows.forEach((row, index) => {
    if (!row.digits || !PLACEHOLDER_NUMBERS.has(row.digits)) return;
    // أول صف هو صاحب البوت: بناخد أول رقم من .env لسه مش مستخدم.
    row.digits = index === 0 ? owners.find((n) => !used.has(n)) || "" : "";
    if (row.digits) used.add(row.digits);
  });
  return rows;
}

/** زراير الكارت: الموقع الشخصي، قناة البوت، لوحة التحكم. */
export function developerCardButtons({ developers = loadDevelopers(), env = process.env } = {}) {
  const channel = loadChannel();
  return [
    { label: "🌐 موقعي الشخصي", url: siteUrl(developers) },
    ...(channel.url ? [{ label: "📢 قناة البوت", url: channel.url }] : []),
    { label: "🖥️ لوحة التحكم", url: dashboardUrl(env) },
  ].filter((c) => c.url);
}

/**
 * الكارت كامل: { text, mentions, ctas, footer, card }.
 * نفس النص بالظبط في الجروب وفي الشات الخاص؛ الفرق بس إن الجروب بياخد
 * الزراير الحقيقية، والخاص بينزل الزراير كسطور لينكات.
 */
export function buildDeveloperCard({ developers = loadDevelopers(), owners = ownerNumbers(), env = process.env } = {}) {
  const rows = developerRows(developers, owners);
  const mentions = [];
  const people = [];
  for (const row of rows) {
    const head = [`• *${row.name || row.alias}*`, row.alias && row.name ? `• ${row.alias}` : ""].filter(Boolean).join(" ");
    people.push(row.digits ? `${head}\n  @${row.digits}` : head);
    if (row.digits) mentions.push(`${row.digits}@s.whatsapp.net`);
  }

  const text = [
    "📌 𝕎𝕖𝕝𝕔𝕠𝕞𝕖 𝕥𝕠 『 𝐀𝐒𝐓𝐀 』 𝔹𝕠𝕥 🩸",
    ...(people.length ? ["👥 *مطورين البوت*\n" + people.join("\n\n")] : []),
    "╔═════════════════╗\n║ ⚠️ This number isn't\n║ a bot. Don't send\n║ commands or\n║ you will be blocked.\n╚═════════════════╝",
  ].join("\n\n");

  return { text, mentions, ctas: developerCardButtons({ developers, env }), footer: CARD_FOOTER, card: buildAstaCard() };
}

/** نص الزراير كسطور - للشات الخاص أو لو الزراير الأصلية مش متاحة. */
export function cardAsText({ text, ctas = [] }) {
  const links = ctas.map((c) => `${c.label}: ${c.url}`).join("\n");
  return links ? `${text}\n\n${links}` : text;
}

/**
 * بيبعت كارت المطورين: زراير أصلية في الجروب، ونص + لينكات في الخاص.
 * بيرجع true لو الرسالة اتبعتت.
 */
export async function sendDeveloperCard({ sock, chatId, quoted, view, loadBaileys } = {}) {
  const built = view || buildDeveloperCard();
  try {
    await createTransport({ loadBaileys }).sendNative(
      sock,
      chatId,
      { text: built.text, footer: built.footer, ctas: built.ctas, mentions: built.mentions, card: built.card },
      quoted ? { quoted } : {}
    );
  } catch {
    await sock.sendMessage(chatId, { text: cardAsText(built), mentions: built.mentions }, quoted ? { quoted } : {});
  }
  return true;
}

export default {
  DEFAULT_SITE,
  DEFAULT_DASHBOARD,
  CARD_FOOTER,
  dashboardUrl,
  ownerNumbers,
  siteUrl,
  developerRows,
  developerCardButtons,
  buildDeveloperCard,
  cardAsText,
  sendDeveloperCard,
};
