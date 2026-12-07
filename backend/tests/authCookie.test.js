const assert = require("node:assert/strict");
const test = require("node:test");
const { readAuthCookie } = require("../utils/authCookie");

test("malformed session cookie is treated as an absent credential", () => {
  assert.equal(readAuthCookie({ headers: { cookie: "__Host-snapup_session=%" } }), "");
});

test("session cookie parser keeps valid secure and development credentials", () => {
  for (const name of ["__Host-snapup_session", "snapup_session"]) {
    const cookie = `unrelated=%; ${name}=header.payload.signature`;
    assert.equal(readAuthCookie({ headers: { cookie } }), "header.payload.signature");
  }
});
