import { db } from "jsonion";
import path from "path";
import { getAccountDataDir } from "../core/account/paths.js";

// Stage 3, item #20: see the identical comment in handlers/owner-pro.js -
// an absolute, account-scoped path sidesteps jsonion's unconfirmed
// relative-path resolution rule instead of depending on it.
const SUB_OWNER_DB_PATH = getAccountDataDir(null)
    ? path.join(getAccountDataDir(null), "sub-owner.json")
    : "handlers/sub-owner.json";
const subOwnerDB = new db(SUB_OWNER_DB_PATH);

function normalize(id) {
  return id ? id.split("@")[0].split(":")[0] : null;
}


async function addSubOwner({ ids }) {
  const list = subOwnerDB.get("ids") || [];
  const added = [];

  for (const rawId of ids || []) {
    const pure = normalize(rawId);
    if (!pure) continue;
    if (!list.includes(pure)) {
      list.push(pure);
      added.push(pure);
    }
  }

  subOwnerDB.set("ids", list);
  return added;
}


async function rmSubOwner({ ids }) {
  let list = subOwnerDB.get("ids") || [];
  const toRemove = (ids || []).map(normalize);
  const before = list.length;
  list = list.filter((id) => !toRemove.includes(id));
  subOwnerDB.set("ids", list);
  return before - list.length;
}


function isSubOwner({ pn, lid }) {
  const list = subOwnerDB.get("ids") || [];
  return list.includes(normalize(pn)) || (lid ? list.includes(normalize(lid)) : false);
}

function getSubOwners() {
  return subOwnerDB.get("ids") || [];
}

export default { addSubOwner, rmSubOwner, isSubOwner, getSubOwners };
