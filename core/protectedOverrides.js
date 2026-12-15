import path from "path";
import { fileURLToPath } from "url";
import { readJsonSafe, writeJsonAtomic } from "./account/safeJson.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK_INTERVAL_MS = 1000;
const FILE_NAME = "protected-overrides.json";

export function overridesFilePath() {
  const explicit = process.env.ASTA_PROTECTED_FILE;
  if (explicit && explicit.trim()) return path.resolve(explicit.trim());
  const dataDir = process.env.DASHBOARD_DATA_DIR && process.env.DASHBOARD_DATA_DIR.trim() ? path.resolve(process.env.DASHBOARD_DATA_DIR.trim()) : path.join(HERE, "..", "dashboard", "data");
  return path.join(dataDir, FILE_NAME);
}

const empty = () => ({ version: 1, plugins: {} });

let cache = { file: null, at: 0, data: empty() };

function sanitize(raw) {
  const plugins = {};
  const source = raw && typeof raw === "object" && raw.plugins && typeof raw.plugins === "object" ? raw.plugins : {};
  for (const [id, entry] of Object.entries(source)) {
    if (typeof id !== "string" || !id || typeof entry?.protected !== "boolean") continue;
    plugins[id] = { protected: entry.protected, by: typeof entry.by === "string" ? entry.by : null, at: typeof entry.at === "string" ? entry.at : null };
  }
  return { version: 1, plugins };
}

function loadFresh() {
  const file = overridesFilePath();
  const data = sanitize(readJsonSafe(file, empty(), { label: FILE_NAME }));
  cache = { file, at: Date.now(), data };
  return data;
}

export function readOverrides({ force = false } = {}) {
  const file = overridesFilePath();
  if (!force && cache.file === file && Date.now() - cache.at < CHECK_INTERVAL_MS) return cache.data.plugins;
  return loadFresh().plugins;
}

export function writeOverride(pluginId, value, by = null) {
  if (typeof pluginId !== "string" || !pluginId.trim()) return false;
  const data = loadFresh();
  data.plugins[pluginId] = { protected: Boolean(value), by: by ? String(by).slice(0, 80) : null, at: new Date().toISOString() };
  writeJsonAtomic(overridesFilePath(), data);
  cache = { file: overridesFilePath(), at: Date.now(), data };
  return true;
}

export function removeOverride(pluginId) {
  const data = loadFresh();
  if (!data.plugins[pluginId]) return false;
  delete data.plugins[pluginId];
  writeJsonAtomic(overridesFilePath(), data);
  cache = { file: overridesFilePath(), at: Date.now(), data };
  return true;
}

export function resetOverridesCache() {
  cache = { file: null, at: 0, data: empty() };
}

export default { overridesFilePath, readOverrides, writeOverride, removeOverride, resetOverridesCache };
