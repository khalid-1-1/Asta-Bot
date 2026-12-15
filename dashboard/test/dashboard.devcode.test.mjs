import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "asta-devcode-"));
const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const USERNAME = "codeadmin";
const PASSWORD = "Test-Pass-123!";

process.env.DASHBOARD_ENABLED = "true";
process.env.DASHBOARD_HOST = "127.0.0.1";
process.env.DASHBOARD_PORT = String(PORT);
process.env.DASHBOARD_ADMIN_USER = USERNAME;
process.env.DASHBOARD_ADMIN_PASSWORD = PASSWORD;
process.env.DASHBOARD_DATA_DIR = tmpData;
process.env.DEV_ACCESS_CODE_FILE = path.join(tmpData, "dev-access.json");

const { startDashboard, stopDashboard } = await import("../server.js");
const { createDevAccessCodeService } = await import("../../core/security/devAccessCode.js");

let passed = 0, failed = 0;
function record(name, ok, notes = "") {
  console.log(`${ok ? "PASS" : "FAIL"} - ${name}${notes ? " :: " + notes : ""}`);
  ok ? passed++ : failed++;
}
const cookieOf = (res) => (res.headers.get("set-cookie") || "").split(";")[0];

const context = {
  getPlugins: () => ({}), reloadAllPlugins: async () => {}, getBotStatus: () => ({ online: true }),
  getStats: () => ({ totalCommands: 0, totalErrors: 0, topCommands: [], commandUsage: {}, knownUsers: 0, knownChats: 0 }),
  getHistoryPath: () => path.join(tmpData, "history.txt"),
};
startDashboard(context);
await new Promise((r) => setTimeout(r, 300));

try {
  {
    const res = await fetch(`${BASE}/api/dev/security-code`);
    record("anonymous request is rejected", res.status === 401, String(res.status));
  }
  const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: USERNAME, password: PASSWORD }) });
  const data = await login.json();
  const cookie = cookieOf(login);
  const csrf = data.csrfToken;
  record("developer logs in", login.status === 200 && !!cookie && !!csrf);

  const get = async () => { const r = await fetch(`${BASE}/api/dev/security-code`, { headers: { Cookie: cookie } }); return { status: r.status, body: await r.json(), cache: r.headers.get("cache-control") }; };
  const first = await get();
  record("developer can read the daily code", first.status === 200 && /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(first.body.code), first.body.code);
  record("the response is not cacheable", first.cache === "no-store");
  record("expiry is the next UTC midnight", new Date(first.body.expiresAt).getUTCHours() === 0 && first.body.remainingMs > 0);
  record("primary owner can renew", first.body.canRotate === true);

  const second = await get();
  record("the code is stable within the day", second.body.code === first.body.code);

  {
    const r = await fetch(`${BASE}/api/dev/security-code/rotate`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "{}" });
    record("renewal without CSRF is rejected", r.status === 403, String(r.status));
  }
  {
    const r = await fetch(`${BASE}/api/dev/security-code/rotate`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: "{}" });
    const body = await r.json();
    record("renewal with CSRF issues a different code", r.status === 200 && body.code && body.code !== first.body.code);
    const after = await get();
    record("the old code is no longer the current one", after.body.code === body.code && after.body.code !== first.body.code);
  }
  {
    const r = await fetch(`${BASE}/api/dev/security-code`, { method: "DELETE", headers: { Cookie: cookie, "X-CSRF-Token": csrf } });
    record("unsupported method is refused", r.status === 405, String(r.status));
  }
  {
    const svc = createDevAccessCodeService();
    record("the service view matches what the API shows", svc.view().code === (await get()).body.code);
  }
} catch (e) {
  record("test ran without an exception", false, e?.stack || String(e));
}

await stopDashboard();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
