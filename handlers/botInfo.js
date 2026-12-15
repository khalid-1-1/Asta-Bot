import fs from "fs";
import path from "path";
import { getAccountId } from "../core/account/paths.js";
import { resolveDataDir } from "../dashboard/lib/data-dir.js";

const DEFAULT_ID = "default";

export function getBotType() {
  return getAccountId(DEFAULT_ID) === DEFAULT_ID ? "أساسي" : "فرعي";
}

export function getBotName() {
  const accountId = getAccountId(DEFAULT_ID);
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(resolveDataDir(), "bot-identities.json"), "utf8"));
    const name = raw?.identities?.[accountId]?.name;
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch {}
  return accountId;
}

export default { getBotType, getBotName };
