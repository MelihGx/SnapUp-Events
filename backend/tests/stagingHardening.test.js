"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { assertSafeEnvironment, readPolicy } = require("../config/environmentSafety");
const fixture = require("./fixtures/stagingPolicy");

function hostedFixture() {
  const { env, policy } = fixture();
  env.RENDER = "true";
  env.RENDER_GIT_BRANCH = "staging";
  env.RENDER_EXTERNAL_URL = policy.staging.apiOrigin;
  env.RENDER_EXTERNAL_HOSTNAME = new URL(policy.staging.apiOrigin).hostname;
  env.STAGING_CREDENTIAL_SHA256_JSON = JSON.stringify({ credentialSha256: policy.staging.credentialSha256 });
  delete policy.staging.credentialSha256;
  return { env, policy };
}

test("staging fixture accepts distinct long secrets and explicit Turnstile mode", () => {
  const { env, policy } = fixture();
  assert.equal(assertSafeEnvironment(env, policy).mode, "staging");
  assert.throws(() => assertSafeEnvironment(env, { ...readPolicy(), staging: null }), { code: "STAGING_POLICY_INCOMPLETE" });
});

test("hosted staging reads pinned hashes only from private environment", () => {
  const { env, policy } = hostedFixture();
  assert.equal(assertSafeEnvironment(env, policy).mode, "staging");
  delete env.STAGING_CREDENTIAL_SHA256_JSON;
  assert.throws(() => assertSafeEnvironment(env, policy), { code: "STAGING_CREDENTIAL_POLICY_INCOMPLETE" });
});

for (const [name, mutate, code] of [
  ["missing APP_ENV", e => { delete e.APP_ENV; }, "STAGING_ENVIRONMENT_SELECTION_REQUIRED"],
  ["missing service ID", e => { delete e.RENDER_SERVICE_ID; }, "RENDER_SERVICE_ID_REQUIRED"],
  ["short JWT secret", e => { e.JWT_SECRET = "short"; }, "STAGING_JWT_SECRET_TOO_SHORT"],
  ["shared guest secret", e => { e.GUEST_JWT_SECRET = e.JWT_SECRET; }, "STAGING_GUEST_SECRET_REQUIRED"],
  ["credential mismatch", e => { e.JWT_SECRET += "-wrong"; }, "STAGING_CREDENTIAL_MISMATCH"],
  ["missing Turnstile keys", e => { e.TURNSTILE_ENABLED = "true"; }, "STAGING_TURNSTILE_CONFIG_INCOMPLETE"],
  ["wrong Render origin", e => { e.RENDER_EXTERNAL_URL = "https://unexpected.invalid"; }, "STAGING_RENDER_ORIGIN_MISMATCH"],
]) {
  test(`hosted staging rejects ${name}`, () => {
    const { env, policy } = hostedFixture();
    mutate(env);
    assert.throws(() => assertSafeEnvironment(env, policy), { code });
  });
}
