const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { once } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { streamEventArchive } = require("../services/eventArchiveService");

test("archive writes a valid ZIP directory with original media and event info", async () => {
  const res = new PassThrough();
  const headers = new Map();
  const chunks = [];
  res.status = (status) => { assert.equal(status, 200); return res; };
  res.setHeader = (key, value) => headers.set(key, value);
  res.on("data", (chunk) => chunks.push(chunk));
  const finished = once(res, "end");
  await streamEventArchive({
    req: new EventEmitter(),
    res,
    event: { event_name: "Synthetic archive" },
    options: { quality: "original" },
    mediaItems: [{ media_id: "photo", media_type: "image", media_url: "https://example.invalid/photo.jpg" }],
    resolveMediaUrl: async () => ({
      buffer: Buffer.from("synthetic original image bytes"),
      key: "original.jpg",
      contentType: "image/jpeg",
    }),
  });
  await finished;
  const zip = Buffer.concat(chunks);
  assert.equal(headers.get("Content-Type"), "application/zip");
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.notEqual(zip.indexOf(Buffer.from("Event-Info.pdf")), -1);
  assert.notEqual(zip.indexOf(Buffer.from("synthetic original image bytes")), -1);
  assert.notEqual(zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])), -1);
});
