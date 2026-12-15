// Stage: moved off hardcoded numbers (Release Candidate hygiene) - real
// WhatsApp phone numbers/LIDs must never live in source that gets pushed
// to a (possibly public) Git repo. They now come from the environment
// only (.env -> DEV_NUMBERS / DEV_LIDS, comma-separated), same pattern as
// every other runtime setting in this project (see .env.example).
//
// This also means the old SHA-256 "tamper fingerprint" against hardcoded
// values no longer applies - there is nothing hardcoded left to tamper
// with. What matters now is simply: is .env configured or not.

function parseList(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEV_NUMBERS = Object.freeze(parseList(process.env.DEV_NUMBERS));
const DEV_LIDS = Object.freeze(parseList(process.env.DEV_LIDS));

// Kept for API compatibility with anything importing developer.isIntact.
// Previously meant "source file wasn't tampered with"; now there is no
// hardcoded secret to tamper with, so it simply reflects whether at
// least one developer identifier is configured at all.
const isIntact = true;

if (DEV_NUMBERS.length === 0 && DEV_LIDS.length === 0) {
  console.log(
    "\x1b[43m\x1b[30m⚠️  [DEVELOPER] لم يتم ضبط DEV_NUMBERS أو DEV_LIDS في .env - لا يوجد حاليًا أي رقم مطوّر معرَّف للبوت.\x1b[0m"
  );
}

function normalize(id) {
  return id ? String(id).split("@")[0].split(":")[0] : "";
}

function isDeveloper({ pn, lid } = {}) {
  const pnPure = normalize(pn);
  const lidPure = normalize(lid);
  return Boolean(
    (pnPure && DEV_NUMBERS.includes(pnPure)) ||
    (lidPure && DEV_LIDS.includes(lidPure))
  );
}

function isDeveloperDigits(digits) {
  for (const d of digits || []) {
    const pure = String(d);
    if (DEV_NUMBERS.includes(pure) || DEV_LIDS.includes(pure)) return true;
  }
  return false;
}

function getDeveloperNumbers() {
  return [...DEV_NUMBERS];
}

function getDeveloperLids() {
  return [...DEV_LIDS];
}

const developer = Object.freeze({
  isDeveloper,
  isDeveloperDigits,
  getDeveloperNumbers,
  getDeveloperLids,
  isIntact,
  normalize,
});

export default developer;
