import developer from "../../handlers/developer.js";
import { expandIdentity, digitsOf } from "../../handlers/identity.js";

export const DEVELOPER_WELCOME_TEXT = "مرحبا بك يا مطوري الفحل والقدوة، كيف يمكنني مساعدتك؟";

function participantIds(p) {
  if (typeof p === "string") return [p];
  return [p?.id, p?.phoneNumber, p?.lid, p?.jid].filter(Boolean);
}

export async function handleDeveloperJoin(sock, update) {
  if (!update || update.action !== "add" || !String(update.id || "").endsWith("@g.us")) return 0;
  let welcomed = 0;
  for (const p of update.participants || []) {
    const ids = participantIds(p);
    const identity = await expandIdentity(sock, ids, { chatId: update.id, useGroup: false });
    if (!developer.isDeveloperDigits(identity.digits)) continue;
    
    
    const rawId = typeof p === "string" ? p : (p?.id || p?.jid || p?.lid);
    const jid = rawId || ids.find((i) => String(i).endsWith("@s.whatsapp.net")) || [...identity.pns][0] || ids[0];
    const mentionNumber = digitsOf(jid);

    await sock.sendMessage(update.id, {
      text: `*${DEVELOPER_WELCOME_TEXT}*\n*مطوري :* @${mentionNumber}`,
      mentions: [jid]
    });
    welcomed += 1;
  }
  return welcomed;
}

export default { handleDeveloperJoin, DEVELOPER_WELCOME_TEXT };
