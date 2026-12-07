const assert = require("node:assert/strict");
const test = require("node:test");
const sharp = require("sharp");
const { buildEventMemoryBookPdf } = require("../services/eventMemoryBookPdf");

const source = "https://res.cloudinary.com/synthetic/image/sample.jpg";

function build(fetchImpl, warnings = []) {
  return buildEventMemoryBookPdf({
    event: { event_name: "Synthetic Memory Book" },
    media: [{ media_id: "synthetic", media_url: source }],
    fetchImpl,
    logger: { warn(_message, details) { warnings.push(details.error); } },
  });
}

test("memory book revalidates the destination before following each redirect", async () => {
  let requests = 0;
  const warnings = [];
  await assert.rejects(build(async (url, options) => {
    requests += 1;
    assert.equal(String(url), source);
    assert.equal(options.redirect, "manual");
    return new Response(null, {
      status: 302,
      headers: { location: "https://unapproved.example/image.jpg" },
    });
  }, warnings), { code: "NO_RENDERABLE_IMAGES" });
  assert.equal(requests, 1);
  assert.deepEqual(warnings, ["Media address is not an allowed delivery host."]);
});

test("memory book accepts an allowlisted redirect and renders the image", async () => {
  const image = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "white" },
  }).jpeg().toBuffer();
  const urls = [];
  const result = await build(async (url) => {
    urls.push(String(url));
    if (urls.length === 1) {
      return new Response(null, { status: 302, headers: { location: "./redirected.jpg" } });
    }
    return new Response(image, { headers: { "content-type": "image/jpeg" } });
  });
  assert.equal(result.includedCount, 1);
  assert.equal(result.buffer.toString("ascii", 0, 4), "%PDF");
  assert.deepEqual(urls, [source, "https://res.cloudinary.com/synthetic/image/redirected.jpg"]);
});

test("memory book stops reading an oversize image without a Content-Length header", async () => {
  let reads = 0;
  let cancelled = false;
  const warnings = [];
  const chunk = new Uint8Array(1024 * 1024);
  await assert.rejects(build(async () => {
    return new Response(new ReadableStream({
      pull(controller) {
        reads += 1;
        if (reads > 55) throw new Error("stream was read past the image limit");
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "image/jpeg" } });
  }, warnings), { code: "NO_RENDERABLE_IMAGES" });
  assert.ok(reads >= 51 && reads <= 52);
  assert.equal(cancelled, true);
  assert.deepEqual(warnings, ["Image is larger than the PDF download limit."]);
});
