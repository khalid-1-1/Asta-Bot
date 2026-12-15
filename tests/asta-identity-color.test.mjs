import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import vm from "vm";

const { validateIdentityPatch, toPublicIdentity, normalizeColor, colorToHex, COLORS } = await import("../dashboard/lib/bot-identity.js");

test("any hex colour is accepted and normalised, legacy preset ids still work", () => {
  const ok = validateIdentityPatch({ color: "#ff8800", accent: "#00ffAA" });
  assert.equal(ok.ok, true);
  assert.equal(ok.patch.color, "#FF8800");
  assert.equal(ok.patch.accent, "#00FFAA");
  assert.equal(validateIdentityPatch({ color: "violet" }).patch.color, "violet");
});

test("invalid colours are rejected", () => {
  for (const bad of ["red", "#fff", "#GGGGGG", "javascript:1", "#12345", 5, null, "#1234567", "url(x)"]) {
    const r = validateIdentityPatch({ color: bad });
    assert.ok(r.errors && r.errors.color, String(bad));
  }
});

test("public identity exposes the hex for custom and preset colours", () => {
  const custom = toPublicIdentity({ color: "#12ABEF", accent: "#FF00AA" });
  assert.equal(custom.colorHex, "#12ABEF");
  assert.equal(custom.accentHex, "#FF00AA");
  const legacy = toPublicIdentity({ color: "violet", accent: "cyan" });
  assert.equal(legacy.colorHex, COLORS.violet);
  assert.equal(toPublicIdentity({ color: "bogus" }).colorHex, COLORS.azure);
  assert.equal(normalizeColor("#abcdef"), "#ABCDEF");
  assert.equal(colorToHex("cyan"), COLORS.cyan);
});

test("picker colour maths round-trips every colour closely", () => {
  const sandbox = { window: {}, document: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL("../dashboard/public/color-picker.js", import.meta.url), "utf8"), sandbox);
  const { hexToHsl, hslToHex } = sandbox.window.AstaColorPicker;
  let worst = 0;
  for (let r = 0; r < 256; r += 17) for (let g = 0; g < 256; g += 17) for (let b = 0; b < 256; b += 17) {
    const hex = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
    const { h, s, l } = hexToHsl(hex);
    const back = hslToHex(h, s, l);
    for (let i = 1; i < 7; i += 2) worst = Math.max(worst, Math.abs(parseInt(hex.slice(i, i + 2), 16) - parseInt(back.slice(i, i + 2), 16)));
  }
  assert.ok(worst <= 6, `worst channel error ${worst}`);
  assert.equal(hslToHex(0, 100, 50), "#FF0000");
  assert.equal(hexToHsl("#FFFFFF").l, 100);
});
