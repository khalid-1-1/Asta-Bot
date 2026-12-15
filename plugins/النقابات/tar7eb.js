import permissions from "../../handlers/permissions.js";
import { executeWelcomePlugin } from "../../core/welcome/index.js";

// الترحيب (welcome) - مستقل تمامًا عن الاستقبال (plugins/النقابات/form.js).
// المنطق كله في core/welcome/ ؛ الملف ده بس بيربط الأمر بنظام الإضافات.
// "ترحيب" لوحدها = تشغيل/إيقاف (نفس السلوك القديم)، وأوامر فرعية للتعديل: "ترحيب مساعدة".
const AstaPlugin = Object.freeze({
  command: "ترحيب",
  description: "تشغيل / إيقاف / تعديل رسالة الترحيب ({prefix}ترحيب مساعدة)",
  usage: "ترحيب [تفعيل|ايقاف|تعديل <نص>|افتراضي|عرض|تجربة|مساعدة]",
  elite: "off",
  requiredLevel: "elite",
  group: true,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on"
});

async function execute({ sock, msg, args }) {
  return executeWelcomePlugin({ kind: "welcome", sock, msg, args, permissions });
}

export default { AstaPlugin, execute };
