const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

module.exports = async function mediaModerationScenarios({ t, sql, connect }) {
  const event = "31000000-0000-0000-0000-000000000001";
  const media = "32000000-0000-0000-0000-000000000001";
  const formerOwner = "33000000-0000-0000-0000-000000000001";
  const newOwner = "33000000-0000-0000-0000-000000000002";
  const moderate = (owner, action) =>
    `select public.moderate_owned_media('${owner}', '${media}', '${event}', '${action}')`;

  await sql(`
    create table public.event(event_id uuid primary key, user_id uuid not null);
    create table public.media_type(media_type_id uuid primary key, media_type text);
    create type public.moderation_test_status as enum ('pending', 'approved', 'rejected');
    create table public.media(
      media_id uuid primary key, event_id uuid references public.event,
      media_type_id uuid references public.media_type, media_status public.moderation_test_status,
      r2_display_key text
    );
    grant select, update on public.event to service_role;
    grant select, update, delete on public.media to service_role;
    grant select on public.media_type to service_role;
    insert into public.event values ('${event}', '${formerOwner}');
    insert into public.media_type values ('34000000-0000-0000-0000-000000000001', 'image');
    insert into public.media values ('${media}', '${event}', '34000000-0000-0000-0000-000000000001', 'pending', 'synthetic/object.webp');
  `);
  try {
    await sql(await fs.readFile(path.join(__dirname, "../../database/2026-12-07-atomic-media-moderation.sql"), "utf8"));
    await t.test("media moderation RPC executes only for service_role", async () => {
      for (const [role, expected] of [["anon", "f"], ["authenticated", "f"], ["service_role", "t"]]) {
        assert.equal(await sql(`select has_function_privilege('${role}', 'public.moderate_owned_media(uuid,uuid,uuid,text)', 'EXECUTE')`), expected);
      }
    });

    for (const action of ["approved", "approve_images", "delete"]) {
      await t.test(`media ${action} waits for ownership transfer and denies the former owner`, async () => {
        await sql(`update public.event set user_id = '${formerOwner}'; update public.media set media_status = 'pending'`);
        const transfer = connect();
        const mutation = connect();
        try {
          await transfer.query(`begin; update public.event set user_id = '${newOwner}' where event_id = '${event}'`);
          const pid = Number(await mutation.query("set role service_role; select pg_backend_pid()"));
          const denied = assert.rejects(
            mutation.query(moderate(formerOwner, action)),
            (error) => error.sqlState === "42501",
          );
          try {
            let blocked = false;
            for (let attempt = 0; attempt < 60 && !blocked; attempt += 1) {
              blocked = (await sql(`select cardinality(pg_blocking_pids(${pid})) > 0`)) === "t";
              if (!blocked) await delay(20);
            }
            assert.equal(blocked, true);
          } finally {
            await transfer.query("commit");
            await denied;
          }
          assert.equal(await sql("select media_status from public.media"), "pending");
        } finally {
          await Promise.all([transfer.close(), mutation.close()]);
        }
      });
    }
    await t.test("current owner can approve and delete, with cleanup keys returned", async () => {
      const asService = async (action) => JSON.parse((await sql(
        `set role service_role; ${moderate(newOwner, action)}`,
      )).split("\n").at(-1));
      assert.equal((await asService("approved")).media_status, "approved");
      assert.equal((await asService("rejected")).media_status, "rejected");
      assert.equal((await asService("approve_images")).approved_count, 1);
      assert.equal((await asService("approve_images")).approved_count, 0);
      assert.equal((await asService("delete")).r2_display_key, "synthetic/object.webp");
      assert.equal(await sql("select count(*) from public.media"), "0");
    });
  } finally {
    await sql(`
      drop function if exists public.moderate_owned_media(uuid, uuid, uuid, text);
      drop table public.media, public.media_type, public.event;
      drop type public.moderation_test_status;
    `);
  }
};
