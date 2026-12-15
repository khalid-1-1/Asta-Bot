import path from "node:path";
import { getAccountDataDir } from "../account/paths.js";
import { createFajrStores } from "./store.js";
import { PrayerTimes } from "./prayerTimes.js";
import { FajrAI } from "./ai.js";
import { FajrService } from "./service.js";
import { runWithoutChannelBrand, excludeSocketFromChannelBrand } from "../channelBrand.js";

let service = null;

export function fajrDataDir() {
  return path.join(getAccountDataDir(path.join(process.cwd(), "asta", "data")), "fajr");
}

export function getFajr() {
  if (service) return service;
  const stores = createFajrStores(fajrDataDir());
  const prayer = new PrayerTimes({ stores, log: (level, msg) => console.log(`[FAJR] ${level}: ${msg}`) });
  const ai = new FajrAI({ stores, getSettings: () => stores.getSettings() });
  service = new FajrService({ stores, prayer, ai });
  return service;
}

export function attachFajr(sock) {
  const s = getFajr();
  s.attach(excludeSocketFromChannelBrand(sock));
  s.start();
  return s;
}

export function detachFajr() {
  if (service) service.detach();
}

export function isFajrManagedChat(chatId) {
  if (!service && !chatId) return false;
  try {
    return getFajr().isManagedChat(chatId);
  } catch {
    return false;
  }
}

export function isFajrPress(press) {
  return Boolean(press) && typeof press.id === "string" && press.id.startsWith("fajr:");
}

export async function handleFajrPress(args) {
  return runWithoutChannelBrand(() => getFajr().handlePress(args));
}

export async function handleBarePrivatePrayer({ sock, msg, identity }) {
  return runWithoutChannelBrand(() => getFajr().handlePrivateRegistration({ sock, msg, identity }));
}

export async function handleFajrGroupChat({ sock, msg, chatId, text, identity }) {
  if (!isFajrManagedChat(chatId)) return { status: "ignored" };
  const ids = [sock?.user?.id, sock?.user?.lid].map((v) => String(v || "").split("@")[0].split(":")[0].replace(/\D/g, "")).filter(Boolean);
  return runWithoutChannelBrand(() => getFajr().handleGroupChat({ msg, chatId, text, identity, botIds: ids }));
}

export default { handleFajrGroupChat, handleBarePrivatePrayer, getFajr, attachFajr, detachFajr, isFajrManagedChat, isFajrPress, handleFajrPress, fajrDataDir };
