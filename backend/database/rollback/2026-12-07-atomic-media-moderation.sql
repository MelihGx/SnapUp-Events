-- Roll back the API callers before dropping this RPC.
begin;

drop function if exists public.moderate_owned_media(uuid, uuid, uuid, text);

commit;
