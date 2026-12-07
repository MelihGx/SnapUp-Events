const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");
const { EventHighlightsError } = require("../services/eventHighlightsService");

const filename = require.resolve("../controllers/eventController");
const source = fs.readFileSync(filename, "utf8");
const load = createRequire(filename);
const baseEvent = { event_id: "a", user_id: "owner", event_code: "ABCDEF", is_event_active: false };

async function getHighlights({ event = baseEvent, settings, owner, settingsError }) {
  let mediaReads = 0;
  let settingsReads = 0;
  const module = { exports: {} };
  const supabase = {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(key, value) { filters[key] = value; return this; },
        async maybeSingle() {
          if (table === "event_settings") {
            assert.equal(filters.event_id, event.event_id);
            settingsReads += 1;
            return { data: settings, error: settingsError };
          }
          assert.equal(table, "event");
          const matches = Object.entries(filters).every(([key, value]) => event[key] === value);
          return { data: matches ? event : null };
        },
      };
    },
  };
  vm.runInNewContext(source, {
    module,
    require(name) {
      if (name === "../utils/eventTypes") return load(name);
      if (name === "../config/supabaseClient") return supabase;
      if (name === "../services/eventHighlightsService") return {
        EventHighlightsError,
        async loadEventHighlightsData() { mediaReads += 1; return { summary: {} }; },
      };
      return {};
    },
  }, { filename });

  let status, payload;
  const handler = owner ? module.exports.getOwnedEventHighlights : module.exports.getPublicEventHighlights;
  await handler({
    params: { eventId: event.event_id, eventCode: event.event_code },
    user: owner ? { user_id: owner } : undefined,
  }, {
    status(value) { status = value; return this; },
    json(value) { payload = value; },
  });
  return { status, payload, mediaReads, settingsReads };
}

test("public Highlights require explicitly enabled gallery access before loading media", async () => {
  for (const settings of [null, { allow_gallery_view: false }, { allow_gallery_view: null }]) {
    const result = await getHighlights({ settings });
    assert.equal(result.status, 403);
    assert.equal(result.payload.code, "HIGHLIGHTS_GALLERY_DISABLED");
    assert.equal(result.mediaReads, 0);
  }
  const allowed = await getHighlights({ settings: { allow_gallery_view: true } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.access.shareable, true);
});

test("public Highlights deny a suspended event before reading settings or media", async () => {
  const result = await getHighlights({ event: { ...baseEvent, admin_suspended: true } });
  assert.equal(result.status, 403);
  assert.equal(result.payload.code, "EVENT_ADMIN_SUSPENDED");
  assert.equal(result.settingsReads, 0);
  assert.equal(result.mediaReads, 0);
});

test("owner retains private preview while a different authenticated user is rejected", async () => {
  const own = await getHighlights({ owner: "owner", settings: null });
  assert.equal(own.status, 200);
  assert.equal(own.payload.access.owner_preview, true);
  assert.equal(own.payload.access.shareable, false);
  const foreign = await getHighlights({ owner: "other", settings: { allow_gallery_view: true } });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.mediaReads, 0);
});

test("public Highlights fail closed if the settings lookup fails", async () => {
  const result = await getHighlights({ settingsError: { message: "synthetic failure" } });
  assert.equal(result.status, 500);
  assert.equal(result.payload.code, "HIGHLIGHTS_ACCESS_CHECK_FAILED");
  assert.equal(result.mediaReads, 0);
});
