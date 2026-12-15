import permissions from "../../handlers/permissions.js";
import { executeWelcomePlugin } from "../../core/welcome/index.js";

// الاستقبال (reception = رسالة "عبي الإستمارة") - مستقل تمامًا عن الترحيب (tar7eb.js).
// "استقبال" لوحدها = تشغيل/إيقاف (نفس السلوك القديم)، وأوامر فرعية للتعديل: "استقبال مساعدة".
const AstaPlugin = Object.freeze({
  command: "استقبال",
  description: "تشغيل / إيقاف / تعديل رسالة الاستقبال ({prefix}استقبال مساعدة)",
  usage: "استقبال [تفعيل|ايقاف|تعديل <نص>|افتراضي|عرض|تجربة|مساعدة]",
  elite: "off",
  requiredLevel: "elite",
  group: true,
  prv: false,
  lock: "off",
  dev: "off",
  asta: "on"
});

async function execute({ sock, msg, args }) {
  return executeWelcomePlugin({ kind: "reception", sock, msg, args, permissions });
}

export default { AstaPlugin, execute };
