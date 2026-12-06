const fs = require("node:fs");
const p = "test/pool.test.js";
const src = fs.readFileSync(p, "utf8");
if (src.includes("an unmeasured budget")) { console.log("already added"); process.exit(0); }
fs.appendFileSync(p, `

test("an unmeasured budget stays unknown instead of becoming zero", () => {
  // Number(null) === 0, so a naive coercion invents an empty budget for a key
  // nobody has probed. Absent must survive as null.
  const quota = pool.normalizeQuota({ remainingRequests: null, limitRequests: null });
  assert.equal(quota.remainingRequests, null);
  assert.equal(quota.limitRequests, null);

  const value = pool.normalizePool(
    { providerId: "p_q", keys: [{ id: "k1", secret: "AAAAAAAAAAAA1" }] },
    "p_q",
  );
  const view = pool.poolView(value, Date.now());
  assert.equal(view.keys[0].quota.remainingRequests, null);
  assert.equal(view.keys[0].remainingShare, null);
  // A real zero is still a zero: out of budget is information, not absence.
  const exhausted = pool.normalizeQuota({ remainingRequests: 0, limitRequests: 100 });
  assert.equal(exhausted.remainingRequests, 0);
});

test("editing a key can replace its secret, and rejects a too-short one", () => {
  const value = pool.normalizePool(
    { providerId: "p_e", keys: [{ id: "k1", label: "old", secret: "AAAAAAAAAAAA1", cooldownUntil: 9e15, backoffLevel: 3 }] },
    "p_e",
  );
  pool.updateKey(value, "k1", { label: "new", secret: "BBBBBBBBBBBB2" }, Date.now());
  const key = value.keys[0];
  assert.equal(key.label, "new");
  assert.equal(key.secret, "BBBBBBBBBBBB2");
  assert.equal(key.cooldownUntil, 0, "a fresh credential carries no old penalty");
  assert.equal(key.backoffLevel, 0);

  assert.throws(() => pool.updateKey(value, "k1", { secret: "short" }, Date.now()), /at least/);
  assert.equal(value.keys[0].secret, "BBBBBBBBBBBB2", "a rejected edit leaves the key alone");

  // A label-only edit must not touch the credential.
  pool.updateKey(value, "k1", { label: "renamed" }, Date.now());
  assert.equal(value.keys[0].secret, "BBBBBBBBBBBB2");
});
`);
console.log("tests appended");
