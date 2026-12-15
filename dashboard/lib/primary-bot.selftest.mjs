import assert from "node:assert/strict";
import { isPrimaryBotUser, bindPrimaryBotUser, bindPrimaryBotUsers, primaryBotUsernames, PRIMARY_ACCOUNT_ID } from "./primary-bot.js";

const mk = (username, role, accountId = null, extra = {}) => ({ userId: "usr_" + username, username, role, accountId, provisioning: accountId ? "complete" : null, ...extra });
function fakeStore(users) {
    return {
        listUsers: () => users.map((u) => ({ ...u })),
        bindAccount: (id, accountId) => { const u = users.find((x) => x.userId === id); if (!u) return null; u.accountId = accountId; u.provisioning = "complete"; return { ...u }; },
    };
}
let n = 0;
const t = (name, fn) => { fn(); n++; console.log("ok -", name); };

t("default primary users are Khalid_1 and Khalid_2 (case-insensitive)", () => {
    assert.deepEqual([...primaryBotUsernames({})].sort(), ["khalid_1", "khalid_2"]);
    assert.equal(isPrimaryBotUser(mk("khalid_1", "owner"), {}), true);
});
t("env PRIMARY_BOT_USERS overrides the list", () => {
    assert.deepEqual([...primaryBotUsernames({ PRIMARY_BOT_USERS: "A, b" })].sort(), ["a", "b"]);
});
t("only role owner counts: a self-registered user with that name is NOT a primary-bot user", () => {
    assert.equal(isPrimaryBotUser(mk("Khalid_1", "user")), false);
    assert.equal(isPrimaryBotUser(mk("Khalid_1", "owner", null, { disabled: true })), false);
});
t("other developers (Venom, admin) are not primary-bot users", () => {
    assert.equal(isPrimaryBotUser(mk("Venom", "owner")), false);
    assert.equal(isPrimaryBotUser(mk("admin", "admin")), false);
});
t("startup binding points Khalid_1 (who had another account) and Khalid_2 at default; nobody else changes", () => {
    const users = [mk("Khalid_1", "owner", "acc_old"), mk("Khalid_2", "owner", null), mk("Venom", "owner", null), mk("bob", "user", "acc_bob"), mk("Khalid_1x", "owner", null)];
    const store = fakeStore(users);
    const bound = bindPrimaryBotUsers(store);
    assert.equal(bound, 2);
    assert.equal(users[0].accountId, PRIMARY_ACCOUNT_ID);
    assert.equal(users[1].accountId, PRIMARY_ACCOUNT_ID);
    assert.equal(users[2].accountId, null);
    assert.equal(users[3].accountId, "acc_bob");
    assert.equal(users[4].accountId, null);
});
t("binding is idempotent", () => {
    const users = [mk("Khalid_1", "owner", "default")];
    assert.equal(bindPrimaryBotUsers(fakeStore(users)), 0);
    const u = bindPrimaryBotUser(fakeStore(users), users[0]);
    assert.equal(u.accountId, "default");
});
console.log(`primary-bot selftest: ${n} passed`);
