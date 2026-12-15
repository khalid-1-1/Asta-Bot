import crypto from "crypto";
import path from "path";
import { resolveDataDir } from "./data-dir.js";
import { readJsonSafe, writeJsonAtomic } from "../../core/account/safeJson.js";

export const MAX_DEVELOPERS = 20;
export const MAX_LINKS = 6;
const FILE_NAME = "developers.json";
const PHONE_RE = /^[0-9]{8,15}$/;

export const DEFAULT_DEVELOPERS = Object.freeze([
  Object.freeze({
    id: "dev_default",
    name: "Khalid",
    alias: "Kurama",
    title: "المطور",
    country: "Egypt",
    whatsapp: "201000000000",
    bio: "",
    links: Object.freeze([
      Object.freeze({ label: "WhatsApp Channel", url: "https://whatsapp.com/channel/0029VbDWluYJJhzW8sTiof28" }),
      Object.freeze({ label: "Website", url: "https://khalid-hisham.vercel.app/" }),
    ]),
  }),
]);

const cloneDefaults = () => JSON.parse(JSON.stringify(DEFAULT_DEVELOPERS));

export function developersFile(dataDir = resolveDataDir()) {
  return path.join(dataDir, FILE_NAME);
}

const clean = (value, max) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function cleanBio(value, max) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim()
    .slice(0, max);
}

function cleanUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 300) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function normalizeWhatsapp(value) {
  const latin = String(value ?? "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const digits = latin.replace(/[\s\-()+]/g, "");
  if (!digits) return "";
  return PHONE_RE.test(digits) ? digits : null;
}

export function validateDevelopers(input) {
  if (!Array.isArray(input)) return { ok: false, error: "developers must be a list" };
  if (input.length > MAX_DEVELOPERS) return { ok: false, error: `At most ${MAX_DEVELOPERS} developers` };
  const seen = new Set();
  const developers = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    if (!raw || typeof raw !== "object") return { ok: false, error: `Developer #${i + 1} is invalid` };
    const name = clean(raw.name, 60);
    if (!name) return { ok: false, error: `Developer #${i + 1}: name is required` };
    const whatsapp = normalizeWhatsapp(raw.whatsapp);
    if (whatsapp === null) return { ok: false, error: `Developer "${name}": the WhatsApp number must be 8 to 15 digits with the country code` };

    const rawLinks = Array.isArray(raw.links) ? raw.links : [];
    if (rawLinks.length > MAX_LINKS) return { ok: false, error: `Developer "${name}": at most ${MAX_LINKS} links` };
    const links = [];
    for (const link of rawLinks) {
      if (!link || (!String(link.url ?? "").trim() && !String(link.label ?? "").trim())) continue;
      const url = cleanUrl(link.url);
      if (!url) return { ok: false, error: `Developer "${name}": every link must be a valid http(s) address` };
      links.push({ label: clean(link.label, 30) || new URL(url).hostname, url });
    }

    let id = clean(raw.id, 40).replace(/[^A-Za-z0-9_-]/g, "");
    if (!id || seen.has(id)) id = `dev_${crypto.randomBytes(4).toString("hex")}`;
    seen.add(id);
    developers.push({
      id,
      name,
      alias: clean(raw.alias, 40),
      title: clean(raw.title, 80),
      country: clean(raw.country, 40),
      whatsapp,
      bio: cleanBio(raw.bio, 300),
      links,
    });
  }
  return { ok: true, developers };
}

export function loadDevelopers(dataDir = resolveDataDir()) {
  const raw = readJsonSafe(developersFile(dataDir), null, { label: FILE_NAME });
  if (!raw || !Array.isArray(raw.developers)) return cloneDefaults();
  const checked = validateDevelopers(raw.developers);
  return checked.ok ? checked.developers : cloneDefaults();
}

export function saveDevelopers(list, dataDir = resolveDataDir(), by = null) {
  const checked = validateDevelopers(list);
  if (!checked.ok) return checked;
  writeJsonAtomic(developersFile(dataDir), { version: 1, updatedAt: new Date().toISOString(), updatedBy: by ? String(by).slice(0, 80) : null, developers: checked.developers });
  return checked;
}

export default { MAX_DEVELOPERS, MAX_LINKS, DEFAULT_DEVELOPERS, developersFile, normalizeWhatsapp, validateDevelopers, loadDevelopers, saveDevelopers };
