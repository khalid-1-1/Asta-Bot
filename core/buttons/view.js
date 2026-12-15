export const view = (build, replace = false) => ({ t: "screen", id: "__view", params: { build }, replace });

export async function openView({ sock, msg, build }) {
  const { getButtonsEngine, isButtonsEnabled } = await import("./index.js");
  const { idsFromMessage } = await import("./ButtonsEngine.js");
  if (!isButtonsEnabled()) return false;
  const owners = idsFromMessage(msg, sock);
  if (!owners.length) return false;
  const engine = getButtonsEngine();
  engine.registerScreen("__view", (ctx, params) => params.build(ctx));
  await engine.open({ sock, msg, chatId: msg.key.remoteJid, owners, screen: "__view", params: { build }, perm: {} });
  return true;
}

export function paged(list, page, size = 10) {
  const total = Math.max(1, Math.ceil(list.length / size));
  const current = Math.min(Math.max(0, page), total - 1);
  return { current, total, rows: list.slice(current * size, current * size + size) };
}

export const pager = (current, total, build) => ({
  prev: current > 0 ? view(build(current - 1), true) : null,
  next: current < total - 1 ? view(build(current + 1), true) : null,
});
