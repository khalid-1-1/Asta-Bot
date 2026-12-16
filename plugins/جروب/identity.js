import axios from "axios";
import path from "path";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { getAccountDataDir } from "../../core/account/paths.js";
import { readJsonSafe, writeJsonAtomic } from "../../core/account/safeJson.js";

// أوامر: name / img / bio / نسخه (حفظ - لصق - عرض)
// كل الأوامر دي بتغيّر هوية المجموعة (الاسم/الصورة/الوصف) لذلك اتحطت في
// ملف واحد وبتشترك في نفس صلاحية "elite" (نفس مستوى أوامر "لينك"/"شات").

export const AstaPlugin = {
  command: ["name", "img", "bio", "نسخه"],
  description: "تغيير اسم/صورة/وصف المجموعة + حفظ واستعادة نسخة كاملة منهم",
  elite: "off",
  // مستوى النخبة بيتفحص جوه execute (تحت) بدل requiredLevel، عشان الرفض يرد على
  // المستخدم بدل ما الأمر يفضل ساكت: denyExecution في messages.js مش بتبعت رسالة.
  group: true,
  prv: false,
  lock: "off",
  dev: "off",
};

function snapshotsFile() {
  const dir = getAccountDataDir(path.join(process.cwd(), "asta"));
  return path.join(dir, "groupSnapshots.json");
}

function loadSnapshots() {
  // { [groupJid]: { [snapshotName]: { subject, desc, image(base64|null), savedAt } } }
  return readJsonSafe(snapshotsFile(), {}, { label: "groupSnapshots.json" });
}

function saveSnapshots(data) {
  writeJsonAtomic(snapshotsFile(), data);
}

// بيدور على اسم نسخة معين في كل الجروبات، ولو موجود في أكتر من جروب
// بياخد الأحدث حفظًا (savedAt). بيرجع { groupJid, snap } أو null.
function findSnapshotAnywhere(all, snapshotName) {
  let best = null;
  for (const [jid, snaps] of Object.entries(all)) {
    const snap = snaps?.[snapshotName];
    if (!snap) continue;
    if (!best || new Date(snap.savedAt || 0) > new Date(best.snap.savedAt || 0)) {
      best = { groupJid: jid, snap };
    }
  }
  return best;
}

async function downloadCurrentPicture(sock, groupJid) {
  for (const kind of ["image", "preview"]) {
    try {
      const url = await sock.profilePictureUrl(groupJid, kind);
      if (!url) continue;
      const res = await axios.get(url, { responseType: "arraybuffer", timeout: 20000 });
      const buffer = Buffer.from(res.data);
      if (buffer.length) return buffer.toString("base64");
    } catch {
      // لا توجد صورة للمجموعة حاليًا أو الرابط مش متاح - ده طبيعي مش خطأ.
    }
  }
  return null;
}

async function prepareImage(buffer) {
  try {
    const mod = await import("sharp");
    const sharp = mod.default || mod;
    return await sharp(buffer).resize(640, 640, { fit: "cover" }).jpeg({ quality: 80 }).toBuffer();
  } catch {
    return buffer;
  }
}

async function applyGroupPicture(sock, groupJid, buffer) {
  const prepared = await prepareImage(buffer);
  let firstError = null;
  try {
    await sock.updateProfilePicture(groupJid, prepared);
    return;
  } catch (err) {
    firstError = err;
  }
  if (typeof sock.query !== "function") throw firstError;
  try {
    await sock.query({
      tag: "iq",
      attrs: { target: groupJid, to: "@s.whatsapp.net", type: "set", xmlns: "w:profile:picture" },
      content: [{ tag: "picture", attrs: { type: "image" }, content: prepared }],
    });
  } catch (err) {
    throw new Error(`${firstError?.message || firstError} | ${err?.message || err}`);
  }
}

async function downloadRepliedImage(sock, msg) {
  const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const imageMsg = quoted?.imageMessage || msg.message?.imageMessage;
  if (!imageMsg) return null;

  const stream = await downloadContentFromMessage(imageMsg, "image");
  let buffer = Buffer.from([]);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
  }
  return buffer.length ? buffer : null;
}

export default {
  AstaPlugin,

  async execute({ sock, msg, args }) {
    const groupJid = msg.key.remoteJid;
    const command = msg.command;

    const react = (emoji) =>
      sock.sendMessage(groupJid, { react: { text: emoji, key: msg.key } });

    const reply = (text) =>
      sock.sendMessage(groupJid, { text }, { quoted: msg });

    if (!groupJid.endsWith("@g.us")) {
      return reply("❌ هذا الأمر يعمل فقط داخل المجموعات.");
    }

    // نفس شرط «النخبة فأعلى» اللي كان متسجل في requiredLevel، بس هنا بقى بيرد
    // على المستخدم لما يترفض، بدل ما الأمر يبان كأنه مش شغال.
    if (Number(msg?.senderLevel ?? 0) < 1) {
      return reply("🚫 أوامر اسم/وصف/صورة المجموعة للنخبة فأعلى.");
    }

    try {
      // ── name <اسم جديد> ──────────────────────────────────────────
      if (command === "name") {
        const newName = args.join(" ").trim();
        if (!newName) return reply("⚠️ اكتب الاسم الجديد بعد الأمر.\nمثال: {prefix}name خالد");
        await sock.groupUpdateSubject(groupJid, newName);
        return react("✅");
      }

      // ── bio <وصف جديد> ───────────────────────────────────────────
      if (command === "bio") {
        const newBio = args.join(" ").trim();
        if (!newBio) return reply("⚠️ اكتب الوصف الجديد بعد الأمر.\nمثال: {prefix}bio صل على النبي");
        await sock.groupUpdateDescription(groupJid, newBio);
        return react("✅");
      }

      // ── img (رد على صورة) ───────────────────────────────────────
      if (command === "img") {
        const buffer = await downloadRepliedImage(sock, msg);
        if (!buffer) return reply("⚠️ رد على صورة وهي اللي هتبقى صورة المجموعة، واكتب {prefix}img.");
        await applyGroupPicture(sock, groupJid, buffer);
        return react("✅");
      }

      // ── نسخه حفظ/لصق/عرض ─────────────────────────────────────────
      if (command === "نسخه") {
        const sub = (args[0] || "").trim();
        const snapshotName = args.slice(1).join(" ").trim();

        if (sub === "حفظ") {
          if (!snapshotName) return reply("⚠️ اكتب اسم النسخة.\nمثال: {prefix}نسخه حفظ قبل_العيد");
          const metadata = await sock.groupMetadata(groupJid);
          const image = await downloadCurrentPicture(sock, groupJid);
          const all = loadSnapshots();
          if (!all[groupJid]) all[groupJid] = {};
          all[groupJid][snapshotName] = {
            subject: metadata?.subject || "",
            desc: metadata?.desc || "",
            image,
            savedAt: new Date().toISOString(),
          };
          saveSnapshots(all);
          return reply(image
            ? `✅ تم حفظ النسخة *${snapshotName}* (الاسم + الوصف + الصورة).`
            : `✅ تم حفظ النسخة *${snapshotName}* (الاسم + الوصف). ⚠️ مقدرتش أجيب صورة الجروب فاتحفظت من غير صورة.`);
        }

        // ── لصق: بيدور على الاسم في كل الجروبات مش بس الحالي ───────
        // وكل خطوة (اسم/وصف/صورة) منفصلة، لو فشلت بيتم تخطيها والاستمرار.
        if (sub === "لصق") {
          if (!snapshotName) return reply("⚠️ اكتب اسم النسخة اللي عايز تسترجعها.");
          const all = loadSnapshots();
          const found = findSnapshotAnywhere(all, snapshotName);
          if (!found) return reply(`❌ لا توجد نسخة باسم *${snapshotName}* في أي مكان.`);
          const { snap } = found;

          const results = [];

          if (snap.subject) {
            try {
              await sock.groupUpdateSubject(groupJid, snap.subject);
              results.push("✅ الاسم");
            } catch (err) {
              results.push(`❌ الاسم (${err.message})`);
            }
          }

          if (snap.desc) {
            try {
              await sock.groupUpdateDescription(groupJid, snap.desc);
              results.push("✅ الوصف");
            } catch (err) {
              results.push(`❌ الوصف (${err.message})`);
            }
          }

          if (snap.image) {
            try {
              await applyGroupPicture(sock, groupJid, Buffer.from(snap.image, "base64"));
              results.push("✅ الصورة");
            } catch (err) {
              results.push(`❌ الصورة (${String(err.message || err).slice(0, 200)})`);
              console.error("❌ فشل لصق صورة الجروب:", err);
            }
          }

          if (!results.length) return reply(`⚠️ النسخة *${snapshotName}* فارغة، لا يوجد شيء لاسترجاعه.`);
          return reply(`♻️ نتيجة استرجاع النسخة *${snapshotName}*:\n${results.join("\n")}`);
        }

        if (sub === "حذف") {
          if (!snapshotName) return reply("⚠️ اكتب اسم النسخة اللي عايز تحذفها.");
          const all = loadSnapshots();
          const found = findSnapshotAnywhere(all, snapshotName);
          if (!found) return reply(`❌ لا توجد نسخة باسم *${snapshotName}*.`);
          delete all[found.groupJid][snapshotName];
          saveSnapshots(all);
          return reply(`🗑️ تم حذف النسخة *${snapshotName}*.`);
        }

        // ── عرض: كل الأسماء من كل الجروبات، من غير أي تفرقة بينهم ──
        if (sub === "عرض") {
          const all = loadSnapshots();
          const names = new Set();
          for (const snaps of Object.values(all)) {
            for (const n of Object.keys(snaps || {})) names.add(n);
          }
          if (!names.size) return reply("📭 لا توجد أي نسخ محفوظة.");
          const list = [...names].map((n, i) => `『 ${i + 1} 』 ${n}`).join("\n");
          return reply(`📜 *النسخ المحفوظة:*\n\n${list}`);
        }

        return reply("⚠️ الاستخدام:\n{prefix}نسخه حفظ <اسم>\n{prefix}نسخه لصق <اسم>\n{prefix}نسخه حذف <اسم>\n{prefix}نسخه عرض");
      }
    } catch (err) {
      console.error("❌ خطأ في أمر هوية المجموعة:", err);
      return reply(`❌ حدث خطأ:\n${err.message}`);
    }
  },
};