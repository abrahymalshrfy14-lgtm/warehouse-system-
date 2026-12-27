create table if not exists public.warehouse_sync (
  id boolean primary key default true check (id),
  data jsonb not null default
    '{"items":[],"moves":[],"custody":[],"audit":[],"deletedItems":[]}'::jsonb,
  revision bigint not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.warehouse_sync enable row level security;
revoke all on public.warehouse_sync from anon, authenticated;

create or replace function public.merge_sync_records(p_existing jsonb, p_local jsonb)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  with records as (
    select item as rec from jsonb_array_elements(coalesce(p_existing, '[]'::jsonb)) as t(item)
    union all
    select item as rec from jsonb_array_elements(coalesce(p_local, '[]'::jsonb)) as t(item)
  ), ranked as (
    select rec,
           coalesce(rec ->> 'syncId', md5(rec::text)) as sync_id,
           row_number() over (
             partition by coalesce(rec ->> 'syncId', md5(rec::text))
             order by coalesce(rec ->> 'syncUpdatedAt', '') desc
           ) as rn
    from records
  )
  select coalesce(jsonb_agg(rec), '[]'::jsonb)
  from ranked where rn = 1
$$;

create or replace function public.merge_warehouse_data(
  p_data jsonb,
  p_base_qty jsonb,
  p_deleted_codes jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  current_data jsonb;
  result_data jsonb;
  merged_items jsonb;
  tombstones jsonb;
  local_item jsonb;
  remote_item jsonb;
  chosen_item jsonb;
  item_code text;
  deleted_code text;
  tombstone_time timestamptz;
  local_time timestamptz;
  remote_time timestamptz;
  baseline numeric;
  local_delta numeric;
  merged_qty numeric;
  now_at timestamptz := now();
begin
  if auth.uid() is null then raise exception 'سجّل الدخول للمزامنة'; end if;
  if p_data is null or p_base_qty is null or p_deleted_codes is null
     or jsonb_typeof(p_data -> 'items') is distinct from 'array'
     or jsonb_typeof(p_data -> 'moves') is distinct from 'array'
     or jsonb_typeof(p_data -> 'custody') is distinct from 'array'
     or jsonb_typeof(p_data -> 'audit') is distinct from 'array'
     or jsonb_typeof(p_base_qty) is distinct from 'object'
     or jsonb_typeof(p_deleted_codes) is distinct from 'array' then
    raise exception 'صيغة بيانات المزامنة غير صحيحة';
  end if;
  if exists (
    select 1 from jsonb_array_elements_text(p_deleted_codes) as t(code)
    where code is null or code = ''
  ) then
    raise exception 'قائمة الأصناف المحذوفة غير صحيحة';
  end if;

  insert into public.warehouse_sync (id)
  values (true)
  on conflict (id) do nothing;
  select data into current_data
  from public.warehouse_sync where id = true for update;

  merged_items := coalesce(current_data -> 'items', '[]'::jsonb);
  tombstones := coalesce(current_data -> 'deletedItems', '[]'::jsonb);

  for deleted_code in
    select code from jsonb_array_elements_text(p_deleted_codes) as t(code)
  loop
    if not exists (
      select 1 from jsonb_array_elements(tombstones) as t(item)
      where item ->> 'code' = deleted_code
    ) then
      tombstones := tombstones || jsonb_build_array(
        jsonb_build_object('code', deleted_code, 'deletedAt', now_at)
      );
    end if;
    select coalesce(jsonb_agg(item), '[]'::jsonb) into merged_items
    from jsonb_array_elements(merged_items) as t(item)
    where coalesce(item ->> '_syncCode', item ->> 'code') <> deleted_code;
  end loop;

  for local_item in
    select item from jsonb_array_elements(p_data -> 'items') as t(item)
  loop
    item_code := coalesce(local_item ->> '_syncCode', local_item ->> 'code');
    if item_code is null or item_code = '' then
      raise exception 'لا يمكن مزامنة صنف دون رقم أو رمز';
    end if;
    if coalesce((local_item ->> 'qty')::numeric, 0) < 0 then
      raise exception 'رصيد الصنف لا يمكن أن يكون سالبًا';
    end if;

    select (item ->> 'deletedAt')::timestamptz into tombstone_time
    from jsonb_array_elements(tombstones) as t(item)
    where item ->> 'code' = item_code
    limit 1;
    local_time := coalesce((local_item ->> 'syncUpdatedAt')::timestamptz, '-infinity'::timestamptz);
    if tombstone_time is not null and local_time <= tombstone_time then
      continue;
    elsif tombstone_time is not null then
      select coalesce(jsonb_agg(t), '[]'::jsonb) into tombstones
      from jsonb_array_elements(tombstones) as t(item) where item ->> 'code' <> item_code;
    end if;

    remote_item := null;
    select item into remote_item
    from jsonb_array_elements(merged_items) as t(item)
    where coalesce(item ->> '_syncCode', item ->> 'code') = item_code
    limit 1;

    if remote_item is null then
      merged_items := merged_items || jsonb_build_array(local_item);
    else
      baseline := nullif(p_base_qty ->> item_code, '')::numeric;
      local_delta := case
        when baseline is null then 0
        else coalesce((local_item ->> 'qty')::numeric, 0) - baseline
      end;
      merged_qty := coalesce((remote_item ->> 'qty')::numeric, 0) + local_delta;
      if merged_qty < 0 then
        raise exception 'تعذر المزامنة: صرف متزامن تجاوز الرصيد؛ راجع الكمية الفعلية قبل إعادة المحاولة';
      end if;
      remote_time := coalesce((remote_item ->> 'syncUpdatedAt')::timestamptz, '-infinity'::timestamptz);
      chosen_item := case when local_time > remote_time then local_item else remote_item end;
      chosen_item := jsonb_set(chosen_item, '{qty}', to_jsonb(merged_qty), true);
      chosen_item := jsonb_set(
        chosen_item, '{syncUpdatedAt}',
        to_jsonb(greatest(local_time, remote_time)), true
      );
      select coalesce(jsonb_agg(item), '[]'::jsonb) into merged_items
      from jsonb_array_elements(merged_items) as t(item)
      where coalesce(item ->> '_syncCode', item ->> 'code') <> item_code;
      merged_items := merged_items || jsonb_build_array(chosen_item);
    end if;
  end loop;

  result_data := jsonb_build_object(
    'items', merged_items,
    'moves', public.merge_sync_records(current_data -> 'moves', p_data -> 'moves'),
    'custody', public.merge_sync_records(current_data -> 'custody', p_data -> 'custody'),
    'audit', public.merge_sync_records(current_data -> 'audit', p_data -> 'audit'),
    'deletedItems', tombstones
  );
  update public.warehouse_sync
  set data = result_data, revision = revision + 1, updated_at = now_at
  where id = true;
  return result_data;
end;
$$;

revoke all on function public.merge_sync_records(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.merge_warehouse_data(jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.merge_warehouse_data(jsonb, jsonb, jsonb) to authenticated;
grant usage on schema public to authenticated;
