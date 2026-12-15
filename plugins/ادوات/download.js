import { createDownloader } from "../../utils/downloader.js";
import { quotedText } from "../../utils/astaText.js";

// أمر "تحميل" - نفس الاسم ونفس طريقة الاستخدام:
//   .تحميل فيديو <رابط>      .تحميل صوت <رابط>
// كان الملف القديم بيصدّر run() بدل execute() فمحمّل الإضافات (handlers/plugins.js)
// كان بيتجاهله وبالتالي الأمر ما كانش بيشتغل أصلًا. المنطق دلوقتي في utils/downloader.js
// (تحقق من الروابط، حماية SSRF، حدود الحجم/الوقت، فحص نوع الملف الحقيقي).
// مصادر التحميل (من غير أي مفتاح إجباري): روابط الملفات المباشرة ← yt-dlp المحلي (لو متثبّت) ← SaveAPI (اختياري، لو SAVEAPI_KEY موجود).
// للفحص: .تحميل فحص (للمطور).
export const AstaPlugin = {
  command: "تحميل",
  description: "تحميل فيديو أو صوت من روابط السوشيال ميديا",
  usage: "تحميل <فيديو|صوت> <رابط>",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  // الرابط جزء من الأمر نفسه: نظام الحماية ما يحذفهوش لمجرد إنه رابط (لسه بيحذف المحظور/المشبوه).
  acceptsLinks: true,
};

const downloader = createDownloader();

export async function execute({ sock, msg, args, sender }) {
  const isDeveloper = msg.isHardcodedOwner === true;
  const words = Array.isArray(args) ? args : [];
  if (isDeveloper && ["فحص", "check"].includes(String(words[0] || "").toLowerCase())) {
    return downloader.diagnose({ sock, msg, link: words[1] || quotedText(msg) || "" });
  }
  return downloader.handle({ sock, msg, args: words, quoted: quotedText(msg), verbose: isDeveloper, userKey: sender?.pn || sender?.lid || msg.key.participant });
}

export default { AstaPlugin, execute };
