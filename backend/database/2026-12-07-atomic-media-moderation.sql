begin;

-- Serialize moderation with updates to the event owner. Lock event before media,
-- consistent with the event-first order used by upload quota and video workers.
create function public.moderate_owned_media(
  p_user_id uuid, p_media_id uuid, p_event_id uuid, p_action text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_owner_id uuid;
  v_media public.media;
  v_count integer;
begin
  if p_action is null or p_action not in ('approve_images', 'delete', 'pending', 'approved', 'rejected')
     or p_user_id is null then
    raise exception 'invalid media operation' using errcode = '22023';
  end if;

  if p_action = 'approve_images' then
    v_event_id := p_event_id;
  else
    select m.event_id into v_event_id from public.media m where m.media_id = p_media_id;
    if not found then
      raise exception 'media not found' using errcode = 'P0002';
    end if;
  end if;

  select e.user_id into v_owner_id
  from public.event e
  where e.event_id = v_event_id
  for no key update;

  if not found or v_owner_id is distinct from p_user_id then
    raise exception 'media operation forbidden' using errcode = '42501';
  end if;

  if p_action = 'approve_images' then
    update public.media m set media_status = 'approved'
    from public.media_type mt
    where m.event_id = v_event_id and m.media_type_id = mt.media_type_id
      and mt.media_type = 'image' and m.media_status <> 'approved';
    get diagnostics v_count = row_count;
    return jsonb_build_object('approved_count', v_count);
  end if;

  if p_action = 'delete' then
    delete from public.media m
    where m.media_id = p_media_id and m.event_id = v_event_id
    returning m.* into v_media;
  else
    -- Match the column type in both text-based and enum-based schemas.
    v_media := jsonb_populate_record(null::public.media, jsonb_build_object('media_status', p_action));
    update public.media m set media_status = v_media.media_status
    where m.media_id = p_media_id and m.event_id = v_event_id
    returning m.* into v_media;
  end if;

  if not found then
    raise exception 'media not found' using errcode = 'P0002';
  end if;
  return to_jsonb(v_media);
end;
$$;

revoke all on function public.moderate_owned_media(uuid, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.moderate_owned_media(uuid, uuid, uuid, text) to service_role;

commit;
