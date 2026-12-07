const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");

const controllerPath = require.resolve("../controllers/eventController");
const controllerSource = fs.readFileSync(controllerPath, "utf8");
const requireFromController = createRequire(controllerPath);

test("event settings reject reactivation of an owned, admin-suspended event before writing", async () => {
  const filters = {};
  const event = { event_id: "event-a", user_id: "owner-a", admin_suspended: true };
  const supabase = {
    from(table) {
      assert.equal(table, "event");
      return {
        select(columns) {
          return {
            eq(column, value) {
              filters[column] = value;
              return this;
            },
            async maybeSingle() {
              if (Object.entries(filters).some(([key, value]) => event[key] !== value)) {
                return { data: null, error: null };
              }
              const data = Object.fromEntries(
                columns.split(", ").map((column) => [column, event[column]]),
              );
              return { data, error: null };
            },
          };
        },
      };
    },
  };

  const controller = { exports: {} };
  vm.runInNewContext(controllerSource, {
    module: controller,
    require(name) {
      if (name === "../config/supabaseClient") return supabase;
      if (name === "../utils/eventTypes") return requireFromController(name);
      return {};
    },
  }, { filename: controllerPath });

  let status;
  let payload;
  await controller.exports.updateEventSettings({
    user: { user_id: "owner-a" },
    params: { eventId: "event-a" },
    body: { is_event_active: true },
  }, {
    status(value) {
      status = value;
      return this;
    },
    json(value) {
      payload = value;
    },
  });

  assert.deepEqual(filters, { event_id: "event-a", user_id: "owner-a" });
  assert.equal(status, 423);
  assert.equal(payload.code, "EVENT_ADMIN_SUSPENDED");
});
