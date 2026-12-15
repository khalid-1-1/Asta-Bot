// node core/channelBrand.selftest.mjs
import assert from "node:assert/strict";
import { brandContent, installChannelBrand, runWithChannelBrand, runWithoutChannelBrand, excludeSocketFromChannelBrand } from "./channelBrand.js";
import { installPrefixResolver, runWithoutPrefixResolution } from "./prefix.js";

const CH = { jid: "120363412906485824@newsletter", name: "Khalid", url: "https://whatsapp.com/channel/x" };
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log("ok -", name); };
const fake = () => { const sent = []; return { sent, sendMessage: async (j, c, o) => { sent.push({ c, o }); } }; };

await t("text, image, video and document get the channel header (copy, original untouched)", () => {
  for (const base of [{ text: "a" }, { image: Buffer.from("x"), caption: "c" }, { video: Buffer.from("x") }, { document: Buffer.from("x"), mimetype: "a/b" }]) {
    const out = brandContent(base, CH);
    assert.equal(out.contextInfo.forwardedNewsletterMessageInfo.newsletterJid, CH.jid);
    assert.equal(out.contextInfo.isForwarded, true);
    assert.equal(base.contextInfo, undefined);
  }
});

await t("existing contextInfo (mentions, ads) is kept", () => {
  const out = brandContent({ text: "a", contextInfo: { mentionedJid: ["1@s.whatsapp.net"], externalAdReply: { title: "t" } } }, CH);
  assert.deepEqual(out.contextInfo.mentionedJid, ["1@s.whatsapp.net"]);
  assert.equal(out.contextInfo.externalAdReply.title, "t");
});

await t("reactions, deletes, edits, polls, stickers, voice and already-branded menus are left alone", () => {
  for (const c of [{ react: { text: "x" } }, { delete: { id: "1" } }, { text: "e", edit: { id: "1" } }, { poll: {} }, { sticker: Buffer.from("x") }, { audio: Buffer.from("x") }, { text: "m", contextInfo: { forwardedNewsletterMessageInfo: { newsletterJid: "z@newsletter" } } }]) {
    assert.equal(brandContent(c, CH), c);
  }
  assert.equal(brandContent({ text: "a" }, { jid: "" }).contextInfo, undefined); // no channel configured -> nothing
});

await t("ordinary messages carry the channel inside and outside a command run; Zarf and Fajr are excluded", async () => {
  process.env.ASTA_CHANNEL_JID = CH.jid; process.env.ASTA_CHANNEL_NAME = CH.name;
  const s = installChannelBrand(installPrefixResolver(fake(), () => ({ prefix: "!" })));
  await s.sendMessage("j", { text: "{prefix}outside" });
  await runWithChannelBrand(async () => { await new Promise((r) => setTimeout(r, 3)); await s.sendMessage("j", { text: "{prefix}inside" }); });
  await runWithoutChannelBrand(() => runWithoutPrefixResolution(async () => { await new Promise((r) => setTimeout(r, 3)); await s.sendMessage("j", { text: "{prefix}zarf" }); }));
  assert.equal(s.sent[0].c.text, "!outside");
  assert.equal(s.sent[0].c.contextInfo.forwardedNewsletterMessageInfo.newsletterJid, CH.jid);
  assert.equal(s.sent[1].c.text, "!inside");
  assert.equal(s.sent[1].c.contextInfo.forwardedNewsletterMessageInfo.newsletterName, "Khalid");
  assert.equal(s.sent[2].c.text, "{prefix}zarf");
  assert.equal(s.sent[2].c.contextInfo, undefined);
});

await t("exclusion wins over an outer branded run and also covers detached async work", async () => {
  const s = installChannelBrand(fake());
  await runWithChannelBrand(async () => {
    await runWithoutChannelBrand(async () => {
      await s.sendMessage("j", { text: "a" });
      setTimeout(() => s.sendMessage("j", { text: "late" }), 1);
    });
    await s.sendMessage("j", { text: "b" });
  });
  await new Promise((r) => setTimeout(r, 15));
  const by = Object.fromEntries(s.sent.map((x) => [x.c.text, x.c.contextInfo]));
  assert.equal(by.a, undefined);
  assert.equal(by.late, undefined);
  assert.ok(by.b.forwardedNewsletterMessageInfo);
});

await t("a Fajr socket view never adds the channel, a normal one does, the original socket is untouched", async () => {
  const s = installChannelBrand(fake());
  const view = excludeSocketFromChannelBrand(s);
  await view.sendMessage("g", { text: "fajr" });
  await s.sendMessage("g", { text: "other" });
  assert.equal(s.sent[0].c.contextInfo, undefined);
  assert.ok(s.sent[1].c.contextInfo.forwardedNewsletterMessageInfo);
  assert.equal(excludeSocketFromChannelBrand(view), view);
});

await t("the header is added once, buttons and existing contextInfo survive, a failing branding never blocks the send", async () => {
  const s = installChannelBrand(fake());
  const first = brandContent({ text: "a" }, CH);
  assert.equal(brandContent(first, CH), first);
  await s.sendMessage("j", first);
  assert.equal(s.sent[0].c, first);
  const bad = installChannelBrand(fake(), { env: { get ASTA_CHANNEL_ON_REPLIES() { throw new Error("boom"); } } });
  await bad.sendMessage("j", { text: "still sent" });
  assert.equal(bad.sent[0].c.text, "still sent");
  assert.equal(brandContent({ viewOnceMessage: {}, text: "x" }, CH).contextInfo, undefined);
});

await t("ASTA_CHANNEL_ON_REPLIES=off switches it off", async () => {
  const s = installChannelBrand(fake(), { env: { ...process.env, ASTA_CHANNEL_ON_REPLIES: "off" } });
  await runWithChannelBrand(() => s.sendMessage("j", { text: "a" }));
  await s.sendMessage("j", { text: "b" });
  assert.equal(s.sent[0].c.contextInfo, undefined);
  assert.equal(s.sent[1].c.contextInfo, undefined);
});

console.log(`channelBrand selftest: ${n} passed`);
