export function digitsOf(jid) {
  if (!jid) return "";
  const head = String(jid).split("@")[0].split(":")[0];
  return /^\d+$/.test(head) ? head : "";
}

export function kindOf(jid) {
  const s = String(jid || "");
  if (s.endsWith("@lid")) return "lid";
  if (s.endsWith("@s.whatsapp.net")) return "pn";
  return null;
}

export function extractIdentity(msg) {
  const key = msg?.key || {};
  const found = { pn: "", lid: "" };
  for (const jid of [key.participant, key.participantAlt]) {
    const kind = kindOf(jid);
    const digits = digitsOf(jid);
    if (kind && digits && !found[kind]) found[kind] = digits;
  }
  return { pn: found.pn, lid: found.lid, name: cleanName(msg?.pushName) };
}

export function cleanName(name) {
  return String(name || "")
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

export function mentionJidOf(member) {
  if (member?.lid) return `${member.lid}@lid`;
  if (member?.pn) return `${member.pn}@s.whatsapp.net`;
  return null;
}

export function privateJidOf(member) {
  if (member?.pn) return `${member.pn}@s.whatsapp.net`;
  if (member?.lid) return `${member.lid}@lid`;
  return null;
}

export function resolveMember(stores, identity, now) {
  const digits = [identity.pn, identity.lid].filter(Boolean);
  if (!digits.length) return null;
  let resolved = null;
  let merged = null;
  stores.participants.updateSync((draft) => {
    const hits = [...new Set(digits.map((d) => draft.index[d]).filter(Boolean))];
    let id = null;
    if (hits.length === 0) {
      draft.seq += 1;
      id = `m${draft.seq}`;
      draft.members[id] = { id, pn: "", lid: "", name: "", firstSeenAt: now, lastSeenAt: now };
    } else {
      hits.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      id = hits[0];
      if (hits.length > 1) merged = { keep: id, drop: hits.slice(1) };
    }
    const member = draft.members[id];
    if (identity.pn) {
      member.pn = identity.pn;
      draft.index[identity.pn] = id;
    }
    if (identity.lid) {
      member.lid = identity.lid;
      draft.index[identity.lid] = id;
    }
    if (identity.name) member.name = identity.name;
    member.lastSeenAt = now;
    if (merged) {
      for (const dropId of merged.drop) {
        const old = draft.members[dropId];
        if (old) {
          if (!member.pn && old.pn) member.pn = old.pn;
          if (!member.lid && old.lid) member.lid = old.lid;
          if (old.firstSeenAt < member.firstSeenAt) member.firstSeenAt = old.firstSeenAt;
          for (const d of [old.pn, old.lid]) if (d) draft.index[d] = id;
          delete draft.members[dropId];
        }
      }
    }
    resolved = { ...member };
  });
  if (merged) {
    stores.registrations.updateSync((draft) => {
      for (const rows of Object.values(draft.days)) {
        for (const dropId of merged.drop) {
          if (rows[dropId]) {
            if (!rows[merged.keep]) rows[merged.keep] = rows[dropId];
            delete rows[dropId];
          }
        }
      }
    });
  }
  return resolved;
}

export function findMember(stores, ids) {
  const data = stores.participants.read();
  for (const d of ids.filter(Boolean)) {
    const id = data.index[d];
    if (id && data.members[id]) return data.members[id];
  }
  return null;
}

export function registerOnce(stores, { date, memberId, now, via = "button" }) {
  let outcome = null;
  stores.registrations.updateSync((draft) => {
    const day = draft.days[date] || (draft.days[date] = {});
    if (day[memberId]) {
      outcome = { status: "duplicate", order: day[memberId].order, at: day[memberId].at };
      return;
    }
    const order = Object.keys(day).length + 1;
    day[memberId] = { at: now, order, via };
    outcome = { status: "registered", order, at: now };
  });
  return outcome;
}

export function dayRows(stores, date) {
  const rows = stores.registrations.read().days[date] || {};
  return Object.entries(rows)
    .map(([memberId, r]) => ({ memberId, at: r.at, order: r.order, via: r.via }))
    .sort((a, b) => a.at - b.at || a.order - b.order);
}

export default { digitsOf, kindOf, extractIdentity, cleanName, mentionJidOf, privateJidOf, resolveMember, findMember, registerOnce, dayRows };
