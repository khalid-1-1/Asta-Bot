import crypto from "node:crypto";

export const digitsOf = (id) => String(id || "").split("@")[0].split(":")[0].replace(/\D/g, "");
export const idsOf = (list) => [...new Set((list || []).map(digitsOf).filter((d) => d.length >= 5))];

export function idsFromMessage(msg, sock) {
  const key = msg?.key || {};
  if (key.fromMe) return idsOf([sock?.user?.id, sock?.user?.lid]);
  const isGroup = String(key.remoteJid || "").endsWith("@g.us");
  return idsOf([key.participant, key.participantAlt, key.remoteJidAlt, isGroup ? null : key.remoteJid]);
}

const ID_PATTERN = /^ab\.([0-9a-f]{8})\.([0-9a-z]{1,4})\.([0-9a-f]{12})$/;

const DEFAULTS = Object.freeze({
  menuTtlMs: 5 * 60 * 1000,
  gameTtlMs: 10 * 60 * 1000,
  inputTtlMs: 90 * 1000,
  sweepMs: 30 * 1000,
  maxSessions: 400,
  dedupeMs: 2 * 60 * 1000,
  throttleMs: 300,
  noticeMs: 15 * 1000,
  maxRows: Math.max(10, Number(process.env.ASTA_BUTTONS_MAX_ROWS) || 200),
  sectionRows: 10,
  maxQuick: 3,
  maxStack: 20,
});

const clip = (value, max) => {
  const chars = Array.from(String(value ?? ""));
  return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
};

const intersects = (a, b) => a.some((x) => b.includes(x));

const plain = (value) =>
  String(value ?? "")
    .replace(/[^\p{L}\p{M}\p{N} ]/gu, "")
    .replace(/[\u064B-\u065F]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^سوره /, "")
    .toLowerCase();

export class ButtonsEngine {
  constructor({ accountId = "default", secret, now = Date.now, transport, getPrefix = () => ".", canRun = async () => true, getCard = () => null, log = () => {}, options = {}, startSweeper = true } = {}) {
    if (!transport) throw new Error("transport_required");
    this.accountId = String(accountId);
    this.secret = secret || crypto.randomBytes(32);
    this.now = now;
    this.transport = transport;
    this.getPrefix = getPrefix;
    this.canRun = canRun;
    this.getCard = getCard;
    this.log = log;
    this.opt = { ...DEFAULTS, ...options };
    this.screens = new Map();
    this.sessions = new Map();
    this.seen = new Map();
    this.pending = new Map();
    this.notified = new Map();
    this.sockRef = null;
    this.timer = null;
    this.registerScreen("__confirm", async (ctx, params) => ({
      title: "⚠️ تأكيد التنفيذ",
      body: `هل تريد تنفيذ *${params.label || params.action?.command || "الأمر"}* ؟`,
      buttons: [
        { label: "✅ تأكيد", action: { ...params.action, confirmed: true } },
        { label: "↩ إلغاء", action: { t: "nav", to: "back" } },
      ],
    }));
    this.registerScreen("__game", async (ctx) => {
      const spec = ctx.session.spec || {};
      return {
        title: spec.title,
        body: spec.body,
        footer: spec.footer,
        listTitle: spec.listTitle || "🎮 اختر",
        items: (spec.options || []).map((o) => ({ label: o.label, description: o.description, action: o.action })),
        buttons: (spec.controls || []).map((c) => ({ label: c.label, action: c.action })),
      };
    });
    if (startSweeper) this.startSweeper();
  }

  registerScreen(id, builder) {
    if (typeof builder !== "function") throw new Error("screen_builder_required");
    this.screens.set(id, builder);
  }

  startSweeper() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweep().catch(() => {});
    }, this.opt.sweepMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  sign(sid, key) {
    return crypto.createHmac("sha256", this.secret).update(`${this.accountId}|${sid}|${key}`).digest("hex").slice(0, 12);
  }

  makeId(sid, key) {
    return `ab.${sid}.${key}.${this.sign(sid, key)}`;
  }

  parseId(id) {
    const m = ID_PATTERN.exec(String(id || ""));
    if (!m) return null;
    const expected = Buffer.from(this.sign(m[1], m[2]));
    const given = Buffer.from(m[3]);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return { forged: true };
    return { sid: m[1], key: m[2] };
  }

  newSid() {
    for (let i = 0; i < 8; i++) {
      const sid = crypto.randomBytes(4).toString("hex");
      if (!this.sessions.has(sid)) return sid;
    }
    throw new Error("sid_exhausted");
  }

  stats() {
    return { sessions: this.sessions.size, seen: this.seen.size, pending: this.pending.size, notified: this.notified.size };
  }

  compile(session, screen) {
    session.actions = new Map();
    let n = 0;
    const reg = (action) => {
      const key = (n++).toString(36);
      session.actions.set(key, action);
      return key;
    };
    const mk = (label, description, action, max) => ({ label: clip(label, max), full: String(label ?? ""), about: String(description ?? ""), description: clip(description, 72), key: reg(action) });

    let items = (screen.items || []).map((i) => mk(i.label, i.description, i.action, 24));
    const pager = [];
    if (screen.pager?.prev) pager.push(mk("◀ السابق", "", screen.pager.prev, 24));
    if (screen.pager?.next) pager.push(mk("▶ التالي", "", screen.pager.next, 24));

    const cand = [];
    for (const b of screen.buttons || []) cand.push({ label: b.label, action: b.action });
    const nav = screen.nav || {};
    if (nav.back && session.stack.length) cand.push({ label: "↩ رجوع", action: { t: "nav", to: "back" } });
    if (nav.home) cand.push({ label: "🏠 الرئيسية", action: { t: "nav", to: "home" } });
    if (nav.refresh) cand.push({ label: "🔄 تحديث", action: { t: "nav", to: "refresh" } });
    if (nav.retry) cand.push({ label: "🔁 إعادة المحاولة", action: { t: "nav", to: "refresh" } });
    if (nav.close) cand.push({ label: "✖ إغلاق", action: { t: "nav", to: "close" } });

    const quick = cand.slice(0, this.opt.maxQuick).map((c) => mk(c.label, "", c.action, 20));
    const overflow = cand.slice(this.opt.maxQuick).map((c) => mk(c.label, "", c.action, 24));

    const room = this.opt.maxRows - pager.length - overflow.length;
    if (items.length > room) items = items.slice(0, Math.max(0, room));

    const listRows = [...items, ...pager];
    const sections = [];
    const sectionTitle = clip(screen.listTitle || "الخيارات", 20);
    for (let i = 0; i < listRows.length; i += this.opt.sectionRows) {
      const chunk = listRows.slice(i, i + this.opt.sectionRows);
      const n = i / this.opt.sectionRows + 1;
      sections.push({ title: n === 1 ? sectionTitle : `${sectionTitle} (${n})`, rows: chunk.map((r) => ({ label: r.label, description: r.description, id: this.makeId(session.sid, r.key) })) });
    }
    if (overflow.length) sections.push({ title: "التنقل", rows: overflow.map((r) => ({ label: r.label, description: "", id: this.makeId(session.sid, r.key) })) });

    const flat = [...items, ...pager, ...quick, ...overflow];
    session.order = flat.map((r) => r.key);
    session.words = flat.map((r) => plain(r.full));

    const head = screen.title ? `*${screen.title}*` : "";
    const text = [head, screen.body || ""].filter(Boolean).join("\n\n");

    return {
      text,
      footer: screen.footer || "",
      quick: quick.map((r) => ({ label: r.label, id: this.makeId(session.sid, r.key) })),
      list: sections.length ? { title: screen.listButton || "📋 القائمة", sections } : null,
      cta: screen.cta || null,
      copy: screen.copy || null,
      card: null,
      flat,
    };
  }

  textOf(view) {
    const lines = view.flat.map((r, i) => `*${i + 1}.* ${r.full}${r.about && r.about !== r.full ? ` — ${r.about}` : ""}`);
    const tail = lines.length ? `\n\n${lines.join("\n")}\n\n_اكتب رقم الخيار أو اسمه_` : "";
    const link = view.cta?.url ? `\n\n${view.cta.label}: ${view.cta.url}` : "";
    const code = view.copy?.code && !view.text.includes(view.copy.code) ? `\n\n${view.copy.code}` : "";
    return `${view.text}${code}${tail}${link}${view.footer ? `\n\n_${view.footer}_` : ""}`;
  }

  async present(sock, session, view, quoted) {
    let sent = null;
    if (this.transport.modeFor(session.chatId) === "native" && (view.quick.length || view.list || view.copy)) {
      try {
        sent = await this.transport.sendNative(sock, session.chatId, view, { quoted });
        session.textMode = false;
      } catch (err) {
        this.transport.forceText(session.chatId);
        this.log("native_send_failed", err?.message || err);
      }
    }
    if (!sent) {
      session.textMode = true;
      sent = await this.transport.sendText(sock, session.chatId, this.textOf(view), { quoted });
    }
    session.lastKey = sent?.key || null;
    return sent;
  }

  async render(sock, session, { quoted, perm, ids } = {}) {
    const builder = this.screens.get(session.current.id);
    if (!builder) throw new Error(`unknown_screen:${session.current.id}`);
    const card = session.card ? this.getCard() : null;
    const screen = await builder({ engine: this, session, perm, ids: ids || [], prefix: this.getPrefix(), sock, card }, session.current.params || {});
    const view = this.compile(session, screen);
    view.card = card;
    session.expiresAt = this.now() + (session.kind === "game" ? this.opt.gameTtlMs : this.opt.menuTtlMs);
    return this.present(sock, session, view, quoted);
  }

  async open({ sock, msg, chatId, kind = "menu", owners, allow, screen = "main", params = {}, stack = [], perm, gameId = null, spec = null, card = false }) {
    this.sockRef = sock;
    const ownerIds = idsOf(owners);
    if (!ownerIds.length) throw new Error("owner_required");

    for (const old of [...this.sessions.values()]) {
      if (old.chatId !== chatId) continue;
      const clash = kind === "game" ? old.kind === "game" && old.gameId === gameId : old.kind !== "game" && intersects(old.owners, ownerIds);
      if (clash) await this.closeSession(sock, old);
    }

    while (this.sessions.size >= this.opt.maxSessions) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      await this.closeSession(sock, oldest);
    }

    const session = {
      sid: this.newSid(),
      kind,
      gameId,
      chatId,
      owners: ownerIds,
      allow: allow || (String(chatId).endsWith("@g.us") ? (ids) => intersects(ids, ownerIds) : () => true),
      stack: [...stack],
      current: { id: screen, params },
      actions: new Map(),
      order: [],
      lastKey: null,
      textMode: false,
      busy: false,
      lastPress: 0,
      card: Boolean(card),
      createdAt: this.now(),
      expiresAt: this.now() + (kind === "game" ? this.opt.gameTtlMs : this.opt.menuTtlMs),
      spec,
    };
    this.sessions.set(session.sid, session);
    try {
      await this.render(sock, session, { quoted: msg, perm, ids: ownerIds });
    } catch (err) {
      this.sessions.delete(session.sid);
      throw err;
    }
    return session;
  }

  async openMenu({ sock, msg, chatId, ids, perm, section = null, card = false }) {
    const target = chatId || msg?.key?.remoteJid;
    return this.open({
      sock,
      msg,
      chatId: target,
      kind: "menu",
      owners: ids,
      screen: section ? "section" : "main",
      params: section ? { id: section, page: 0 } : {},
      stack: section ? [{ id: "main", params: {} }] : [],
      perm,
      card,
    });
  }

  async gameKeyboard(sock, chatId, spec) {
    if (this.transport.modeFor(chatId) !== "native") return null;
    const owners = idsOf(spec.owners);
    if (!owners.length) return null;
    const toAction = (o) => {
      if (o.menu) return { t: "menu", section: o.menu };
      if (o.input) return { t: "input", command: o.input, prompt: o.prompt };
      if (o.command) return { t: "cmd", command: o.command, args: o.args || "", keep: true };
      return { t: "inject", text: String(o.text ?? "") };
    };
    const normalized = {
      title: spec.title,
      body: spec.body,
      footer: spec.footer,
      listTitle: spec.listTitle,
      turnIds: spec.turnIds ? idsOf(spec.turnIds) : null,
      options: (spec.options || []).map((o) => ({ label: o.label, description: o.description, action: toAction(o) })),
      controls: (spec.controls || []).map((c) => ({ label: c.label, action: toAction(c) })),
    };
    return this.open({ sock, msg: null, chatId, kind: "game", gameId: spec.gameId, owners, screen: "__game", spec: normalized });
  }

  async closeGame(sock, chatId, gameId) {
    for (const s of [...this.sessions.values()]) {
      if (s.kind === "game" && s.chatId === chatId && s.gameId === gameId) await this.closeSession(sock, s);
    }
  }

  async closeSession(sock, session) {
    this.sessions.delete(session.sid);
  }

  async reply(sock, chatId, text, quoted) {
    try {
      await sock.sendMessage(chatId, { text }, quoted ? { quoted } : {});
    } catch (err) {
      this.log("reply_failed", err?.message || err);
    }
  }

  async react(sock, msg, emoji) {
    try {
      if (msg?.key) await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } });
    } catch {}
  }

  seenPress(id) {
    const t = this.now();
    if (!id) return false;
    if (this.seen.has(id)) return true;
    this.seen.set(id, t);
    return false;
  }

  async notifyOnce(sock, msg, chatId, ids, text) {
    const k = `${chatId}|${ids[0] || "x"}`;
    const last = this.notified.get(k) || 0;
    if (this.now() - last < this.opt.noticeMs) return;
    this.notified.set(k, this.now());
    await this.reply(sock, chatId, text, msg);
  }

  async handlePress({ sock, msg, chatId, press, ids, perm }) {
    this.sockRef = sock;
    if (!press || typeof press.id !== "string") return { status: "invalid" };
    if (this.seenPress(msg?.key?.id)) return { status: "duplicate" };

    const parsed = this.parseId(press.id);
    if (!parsed) return { status: "invalid" };
    if (parsed.forged) return { status: "forged" };

    const session = this.sessions.get(parsed.sid);
    if (!session || session.expiresAt <= this.now()) {
      if (session) await this.closeSession(sock, session);
      await this.notifyOnce(sock, msg, chatId, ids, "⌛ انتهت صلاحية هذه القائمة، اكتب *{prefix}اوامر* من جديد.");
      return { status: "expired" };
    }
    if (session.chatId !== chatId) return { status: "wrong-chat" };
    if (press.quotedId && session.lastKey?.id && press.quotedId !== session.lastKey.id) {
      await this.react(sock, msg, "⌛");
      await this.notifyOnce(sock, msg, chatId, ids, "⌛ دي رسالة قديمة، استخدم آخر قائمة وصلتك.");
      return { status: "stale" };
    }
    if (!session.allow(ids)) {
      await this.react(sock, msg, "🚫");
      return { status: "forbidden" };
    }
    if (session.busy) return { status: "busy" };
    if (this.now() - session.lastPress < this.opt.throttleMs) return { status: "throttled" };
    session.lastPress = this.now();
    return this.runKey({ sock, msg, session, key: parsed.key, ids, perm: typeof perm === "function" ? await perm() : perm });
  }

  async runKey({ sock, msg, session, key, ids, perm }) {
    const action = session.actions.get(key);
    if (!action) return { status: "stale" };
    session.busy = true;
    try {
      const status = await this.execute({ sock, msg, session, action, ids, perm });
      return { status: status || "ok" };
    } catch (err) {
      this.log("press_failed", err?.message || err);
      await this.reply(sock, session.chatId, "❌ حصل خطأ أثناء تنفيذ الاختيار، حاول مرة تانية.", msg);
      return { status: "error" };
    } finally {
      session.busy = false;
    }
  }

  async execute({ sock, msg, session, action, ids, perm }) {
    const rerender = () => this.render(sock, session, { quoted: msg, perm, ids });

    switch (action.t) {
      case "nav": {
        if (action.to === "close") {
          await this.closeSession(sock, session);
          return "closed";
        }
        if (action.to === "refresh") {
          await rerender();
          return "ok";
        }
        if (action.to === "home") {
          session.stack = [];
          session.current = { id: "main", params: {} };
          await rerender();
          return "ok";
        }
        const prev = session.stack.pop();
        if (!prev) {
          if (session.kind === "game") {
            await this.closeSession(sock, session);
            return "closed";
          }
          session.current = { id: "main", params: {} };
        } else {
          session.current = prev;
        }
        await rerender();
        return "ok";
      }
      case "screen": {
        if (session.stack.length >= this.opt.maxStack) session.stack.shift();
        if (!action.replace) session.stack.push(session.current);
        session.current = { id: action.id, params: action.params || {} };
        await rerender();
        return "ok";
      }
      case "cmd": {
        if (!(await this.canRun(action.command, perm))) {
          await this.reply(sock, session.chatId, "🚫 هذا الأمر غير متاح لك.", msg);
          return "denied";
        }
        if (action.confirm && !action.confirmed) {
          session.stack.push(session.current);
          session.current = { id: "__confirm", params: { action, label: action.label || action.command } };
          await rerender();
          return "confirm";
        }
        const text = `${this.getPrefix()}${action.command}${action.args ? ` ${action.args}` : ""}`;
        this.inject(sock, msg, text);
        if (!action.keep) await this.closeSession(sock, session);
        return "ok";
      }
      case "input": {
        if (!(await this.canRun(action.command, perm))) {
          await this.reply(sock, session.chatId, "🚫 هذا الأمر غير متاح لك.", msg);
          return "denied";
        }
        this.setPending({ chatId: session.chatId, ids, command: action.command });
        await this.closeSession(sock, session);
        await this.reply(sock, session.chatId, `✍️ ${action.prompt || "اكتب القيمة المطلوبة"}\n\nللإلغاء اكتب: *إلغاء*`, msg);
        return "input";
      }
      case "inject": {
        if (session.spec?.turnIds && !intersects(ids, session.spec.turnIds)) {
          await this.react(sock, msg, "⏳");
          return "not-turn";
        }
        this.inject(sock, msg, action.text);
        return "ok";
      }
      case "menu": {
        await this.closeSession(sock, session);
        await this.openMenu({ sock, msg, chatId: session.chatId, ids, perm, section: action.section, card: session.card });
        return "ok";
      }
      case "run": {
        await action.fn({ sock, msg, session, ids, perm, engine: this });
        return "ok";
      }
      default:
        return "stale";
    }
  }

  inject(sock, baseMsg, text, { contextInfo } = {}) {
    const k = baseMsg.key;
    const message = contextInfo ? { extendedTextMessage: { text, contextInfo } } : { conversation: text };
    const key = { remoteJid: k.remoteJid, fromMe: Boolean(k.fromMe), id: `ASTABTN${crypto.randomBytes(8).toString("hex").toUpperCase()}` };
    if (k.participant) key.participant = k.participant;
    if (k.participantAlt) key.participantAlt = k.participantAlt;
    if (k.remoteJidAlt) key.remoteJidAlt = k.remoteJidAlt;
    const synthetic = { key, pushName: baseMsg.pushName, message, messageTimestamp: Math.floor(this.now() / 1000), __astaButton: true };
    sock.ev.emit("messages.upsert", { messages: [synthetic], type: "notify" });
    return synthetic;
  }

  setPending({ chatId, ids, command }) {
    const idList = idsOf(ids);
    for (const [k, v] of this.pending) if (v.chatId === chatId && intersects(v.ids, idList)) this.pending.delete(k);
    this.pending.set(crypto.randomBytes(6).toString("hex"), { chatId, ids: idList, command, expiresAt: this.now() + this.opt.inputTtlMs });
  }

  async handleText({ sock, msg, chatId, ids, text, perm }) {
    this.sockRef = sock;
    const clean = String(text || "").trim();
    if (!clean) return { consumed: false };

    for (const [k, p] of this.pending) {
      if (p.chatId !== chatId || !intersects(p.ids, ids)) continue;
      if (p.expiresAt <= this.now()) {
        this.pending.delete(k);
        continue;
      }
      this.pending.delete(k);
      if (clean === "إلغاء" || clean === "الغاء") {
        await this.reply(sock, chatId, "✅ تم الإلغاء.", msg);
        return { consumed: true, status: "cancelled" };
      }
      const prefix = this.getPrefix();
      if (prefix && clean.startsWith(prefix)) return { consumed: false };
      const permission = typeof perm === "function" ? await perm() : perm;
      if (!(await this.canRun(p.command, permission))) {
        await this.reply(sock, chatId, "🚫 هذا الأمر غير متاح لك.", msg);
        return { consumed: true, status: "denied" };
      }
      const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
      this.inject(sock, msg, `${prefix}${p.command} ${clean}`, { contextInfo });
      return { consumed: true, status: "ok" };
    }

    const numeric = /^\d{1,3}$/.test(clean);
    const word = plain(clean);
    if (!numeric && !word) return { consumed: false };
    const candidates = [...this.sessions.values()]
      .filter((s) => s.chatId === chatId && s.textMode && s.kind !== "game" && s.expiresAt > this.now() && s.allow(ids))
      .sort((a, b) => b.createdAt - a.createdAt);
    const session = candidates[0];
    if (!session) return { consumed: false };
    const key = session.order[numeric ? Number(clean) - 1 : (session.words || []).indexOf(word)];
    if (!key) return { consumed: false };
    if (session.busy) return { consumed: true, status: "busy" };
    const permission = typeof perm === "function" ? await perm() : perm;
    const result = await this.runKey({ sock, msg, session, key, ids, perm: permission });
    return { consumed: true, status: result.status };
  }

  hasActivity(chatId) {
    for (const p of this.pending.values()) if (p.chatId === chatId) return true;
    for (const s of this.sessions.values()) if (s.chatId === chatId && s.textMode && s.kind !== "game") return true;
    return false;
  }

  async sweep() {
    const t = this.now();
    for (const s of [...this.sessions.values()]) {
      if (s.expiresAt <= t) await this.closeSession(this.sockRef, s);
    }
    for (const [k, ts] of this.seen) if (t - ts > this.opt.dedupeMs) this.seen.delete(k);
    for (const [k, p] of this.pending) if (p.expiresAt <= t) this.pending.delete(k);
    for (const [k, ts] of this.notified) if (t - ts > this.opt.noticeMs * 4) this.notified.delete(k);
  }
}

export default ButtonsEngine;
