const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");

test("R2 cleanup reports failed deletions without interrupting remaining variants", async () => {
  const servicePath = require.resolve("../services/r2MediaService");
  const service = { exports: {} };
  const requireFromService = createRequire(servicePath);
  const requested = [];
  const errors = [];

  vm.runInNewContext(fs.readFileSync(servicePath, "utf8"), {
    module: service,
    console: { error(message, details) { errors.push([message, { ...details }]); } },
    require(name) {
      if (name !== "../config/r2") return requireFromService(name);
      return {
        getR2Buckets: () => ({ originals: "originals", display: "display" }),
        getR2Client: () => ({
          async send(command) {
            requested.push(command.input);
            if (command.input.Bucket === "originals") {
              throw Object.assign(new Error("synthetic failure"), { name: "AccessDenied" });
            }
          },
        }),
      };
    },
  }, { filename: servicePath });

  await service.exports.deleteMediaAssets({
    originalKey: "a/original.jpg",
    displayKey: "a/display.webp",
    posterKey: "a/poster.webp",
  });
  assert.deepEqual(requested.map(({ Bucket, Key }) => [Bucket, Key]), [
    ["originals", "a/original.jpg"],
    ["display", "a/display.webp"],
    ["display", "a/poster.webp"],
  ]);
  assert.deepEqual(errors, [
    ["R2 media asset deletion failed", { variant: "original", code: "AccessDenied" }],
  ]);
});
