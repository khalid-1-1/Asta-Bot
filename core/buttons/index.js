import { ButtonsEngine } from "./ButtonsEngine.js";
import { createTransport } from "./transport.js";
import { registerCatalog } from "./catalog.js";
import { launchers } from "./games.js";
import menuData from "../../handlers/menuData.js";
import { getLiveSettings } from "../account/accountSettings.js";
import { getAccountId, getAccountDataDir } from "../account/paths.js";
import { buildCard, resolveChannelJid } from "./card.js";
import path from "node:path";

let engine = null;
let transport = null;

export function isButtonsEnabled() {
  return String(process.env.ASTA_BUTTONS || "on").toLowerCase() !== "off";
}

export function getButtonsTransport() {
  if (!transport) transport = createTransport();
  return transport;
}

export function getButtonsEngine() {
  if (engine) return engine;
  engine = new ButtonsEngine({
    accountId: getAccountId(),
    transport: getButtonsTransport(),
    getPrefix: () => {
      try {
        return getLiveSettings().prefix || "";
      } catch {
        return "";
      }
    },
    canRun: async (command, perm) => {
      const handler = menuData.findHandlerByCommand(command);
      return Boolean(handler) && menuData.canRunBy(handler, perm);
    },
    getCard: () => {
      try {
        return buildCard({ dataDir: getAccountDataDir(path.join(process.cwd(), "asta", "data")) });
      } catch {
        return null;
      }
    },
    log: (...args) => console.error("[BUTTONS]", ...args),
  });
  registerCatalog(engine, { menuData, launchers });
  return engine;
}

export async function prepareCard(sock) {
  try {
    await resolveChannelJid(sock);
  } catch {}
}

export async function sendGameKeyboard(sock, chatId, spec) {
  if (!isButtonsEnabled()) return null;
  try {
    return await getButtonsEngine().gameKeyboard(sock, chatId, spec);
  } catch (err) {
    console.error("[BUTTONS] game keyboard failed:", err?.message || err);
    return null;
  }
}

export async function clearGameKeyboard(sock, chatId, gameId) {
  if (!isButtonsEnabled()) return;
  try {
    await getButtonsEngine().closeGame(sock, chatId, gameId);
  } catch {}
}

export default { prepareCard, getButtonsEngine, getButtonsTransport, isButtonsEnabled, sendGameKeyboard, clearGameKeyboard };
