-- Werkzeugschalter, Warteschlange und Live-Protokoll.
-- Die Quelle teilt Drossel, Pause und Sperre. Schalter und Protokoll gehören zum Arbeitsbereich.

alter table app.reise_provider_state
  add column paused_until timestamptz,
  add column month date,
  add column month_count integer not null default 0 check (month_count >= 0),
  add column lease uuid,
  add column lease_until timestamptz;

create table app.reise_provider_switch (
  workspace_id uuid not null references app.workspaces(id) on delete cascade,
  event_key text not null default '' check (event_key = '' or event_key ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  provider text not null check (provider ~ '^[a-z_]{1,40}$'),
  enabled boolean not null,
  primary key (workspace_id, event_key, provider)
);
alter table app.reise_provider_switch enable row level security;
alter table app.reise_provider_switch force row level security;
revoke all on app.reise_provider_switch from public, anon, authenticated, service_role;

alter table app.reise_provider_log
  add column run uuid,
  add column event_key text check (event_key ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  add column group_key text check (group_key ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  add column state text check (state in ('gestartet', 'cache', 'ok', 'leer', 'fehler', 'uebersprungen')),
  add column cost_cents numeric(10,2) not null default 0 check (cost_cents >= 0),
  add column summary text check (length(summary) <= 300),
  add column input jsonb check (octet_length(input::text) <= 32768),
  add column output jsonb check (octet_length(output::text) <= 32768);
create index on app.reise_provider_log (workspace_id, run, id);
create index on app.reise_provider_log (workspace_id, provider, at);
create index on app.reise_provider_log (workspace_id, event_key, at desc);

create or replace function api.reise_tool_switches(p_user uuid, p_ws uuid, p_event text default '') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_object_agg(s.provider, s.enabled)
    from app.reise_provider_switch s where s.workspace_id = p_ws and s.event_key = p_event), '{}'::jsonb);
end $$;

create or replace function api.reise_tool_set(p_user uuid, p_ws uuid, p_provider text, p_event text, p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'owner');
  if p_provider is null or p_provider !~ '^[a-z_]{1,40}$' or p_event is null
     or (p_event <> '' and p_event !~ '^[A-Za-z0-9_.:-]{1,120}$') then
    raise exception 'invalid provider or event' using errcode = 'TK422';
  end if;
  if p_enabled is null then
    delete from app.reise_provider_switch where workspace_id = p_ws and event_key = p_event and provider = p_provider;
  else
    insert into app.reise_provider_switch (workspace_id, event_key, provider, enabled)
      values (p_ws, p_event, p_provider, p_enabled)
    on conflict (workspace_id, event_key, provider) do update set enabled = excluded.enabled;
    if p_enabled and p_event = '' then
      update app.reise_provider_state set blocked_at = null, reason = null where provider = p_provider;
    end if;
  end if;
  perform app.audit(p_user, p_ws, 'reise.provider_set', p_provider, true,
    jsonb_build_object('enabled', p_enabled, 'event', nullif(p_event, '')));
end $$;

create or replace function api.reise_tool_pause(p_user uuid, p_ws uuid, p_provider text, p_until timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if p_provider is null or p_provider !~ '^[a-z_]{1,40}$' or p_until is null or not isfinite(p_until) then
    raise exception 'invalid pause' using errcode = 'TK422';
  end if;
  insert into app.reise_provider_state (provider, paused_until) values (p_provider, p_until)
    on conflict (provider) do update set paused_until = greatest(app.reise_provider_state.paused_until, excluded.paused_until);
end $$;

create or replace function api.reise_tool_states(p_user uuid, p_ws uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_object_agg(s.provider, jsonb_build_object(
    'blockedAt', s.blocked_at, 'reason', s.reason, 'pausedUntil', s.paused_until,
    'day', s.day, 'count', s.day_count, 'month', s.month, 'monthCount', s.month_count,
    'lastAt', s.last_at, 'lastError', s.last_error)) from app.reise_provider_state s), '{}'::jsonb);
end $$;

-- Eine Lease bleibt bis nach dem letzten Netzversuch und dem Protokolleintrag bestehen.
-- Nach Abbruch der Edge Function läuft sie aus.
create or replace function api.reise_tool_claim(
  p_user uuid, p_ws uuid, p_provider text, p_interval_ms integer, p_day_limit integer, p_month_limit integer,
  p_per_call numeric, p_cap numeric
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  s app.reise_provider_state;
  t timestamptz := clock_timestamp();
  today date := (t at time zone 'UTC')::date;
  month_start date := date_trunc('month', today::timestamp)::date;
  spent numeric;
  slot timestamptz;
  ticket uuid := gen_random_uuid();
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if p_provider is null or p_provider !~ '^[a-z_]{1,40}$'
     or p_interval_ms is null or p_interval_ms not between 0 and 60000
     or p_day_limit < 0 or p_month_limit < 0 or p_per_call is null
     or p_per_call not between 0 and 99999999 or p_cap not between 0 and 99999999 then
    raise exception 'invalid limits' using errcode = 'TK422';
  end if;
  insert into app.reise_provider_state (provider) values (p_provider) on conflict do nothing;
  select * into s from app.reise_provider_state where provider = p_provider for update;
  if s.lease_until > t then return jsonb_build_object('ok', false, 'waitMs', 1000, 'reason', 'busy'); end if;
  if s.blocked_at is not null or s.paused_until > t then
    return jsonb_build_object('ok', false, 'waitMs', 0, 'reason', 'off');
  end if;
  if s.day is distinct from today then s.day_count := 0; end if;
  if s.month is distinct from month_start then s.month_count := 0; end if;
  if s.day_count >= p_day_limit then return jsonb_build_object('ok', false, 'waitMs', 0, 'reason', 'day'); end if;
  if s.month_count >= p_month_limit then return jsonb_build_object('ok', false, 'waitMs', 0, 'reason', 'month'); end if;
  if p_cap is not null then
    select coalesce(sum(l.cost_cents), 0) into spent from app.reise_provider_log l
      where l.workspace_id = p_ws and l.provider = p_provider and l.at >= (month_start::timestamp at time zone 'UTC');
    if spent + p_per_call > p_cap then return jsonb_build_object('ok', false, 'waitMs', 0, 'reason', 'cap'); end if;
  end if;
  slot := greatest(t, s.last_at + make_interval(secs => p_interval_ms / 1000.0));
  update app.reise_provider_state set day = today, day_count = s.day_count + 1, month = month_start,
    month_count = s.month_count + 1, last_at = slot, lease = ticket, lease_until = slot + interval '100 seconds'
    where provider = p_provider;
  return jsonb_build_object('ok', true, 'waitMs', ceil(extract(epoch from slot - t) * 1000)::int, 'lease', ticket);
end $$;

create or replace function api.reise_tool_release(p_user uuid, p_ws uuid, p_provider text, p_lease uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  update app.reise_provider_state set lease = null, lease_until = null where provider = p_provider and lease = p_lease;
end $$;

create or replace function api.reise_tool_event(
  p_user uuid, p_ws uuid, p_run uuid, p_event text, p_group text, p_provider text, p_job text, p_state text,
  p_ms integer, p_cost numeric, p_summary text, p_cached boolean, p_input jsonb, p_output jsonb
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if p_run is null or p_provider is null or p_provider !~ '^[a-z_]{1,40}$'
     or (p_event is not null and p_event !~ '^[A-Za-z0-9_.:-]{1,120}$')
     or (p_group is not null and p_group !~ '^[A-Za-z0-9_.:-]{1,120}$')
     or p_job is null or length(p_job) > 200 or p_summary is null or length(p_summary) > 300
     or p_state is null or p_state not in ('gestartet', 'cache', 'ok', 'leer', 'fehler', 'uebersprungen')
     or p_ms is null or p_ms < 0 or p_cost is null or p_cost not between 0 and 99999999 or p_cached is null then
    raise exception 'invalid event' using errcode = 'TK422';
  end if;
  if octet_length(p_input::text) > 32768 then p_input := jsonb_build_object('gekuerzt', true, 'zeichen', length(p_input::text)); end if;
  if octet_length(p_output::text) > 32768 then p_output := jsonb_build_object('gekuerzt', true, 'zeichen', length(p_output::text)); end if;
  insert into app.reise_provider_log (
    workspace_id, user_id, run, event_key, group_key, provider, job, state, ms, cost_cents,
    summary, cached, input, output, request, ok, message
  ) values (
    p_ws, p_user, p_run, p_event, p_group, p_provider, p_job, p_state, p_ms, p_cost,
    p_summary, p_cached, p_input, p_output, '', p_state in ('ok', 'leer', 'gestartet', 'cache'), p_summary
  );
  if p_state = 'fehler' then
    update app.reise_provider_state set last_error = left(p_summary, 200) where provider = p_provider;
  elsif p_state in ('ok', 'leer') and not p_cached then
    update app.reise_provider_state set last_error = null where provider = p_provider;
  end if;
end $$;

create or replace function api.reise_tool_run_log(p_user uuid, p_ws uuid, p_run uuid, p_after bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_agg(jsonb_build_object(
    'id', l.id, 'at', l.at, 'run', l.run, 'event', l.event_key, 'group', l.group_key, 'provider', l.provider,
    'job', l.job, 'state', l.state, 'ms', l.ms, 'costCents', l.cost_cents, 'summary', l.summary, 'cached', l.cached
  ) order by l.id) from app.reise_provider_log l
    where l.workspace_id = p_ws and l.run = p_run and l.id > greatest(p_after, 0)), '[]'::jsonb);
end $$;

create or replace function api.reise_tool_log_detail(p_user uuid, p_ws uuid, p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return (select jsonb_build_object('input', l.input, 'output', l.output)
    from app.reise_provider_log l where l.workspace_id = p_ws and l.id = p_id);
end $$;

create or replace function api.reise_tool_runs(p_user uuid, p_ws uuid, p_event text, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_agg(to_jsonb(r) order by r."startedAt" desc, r.run) from (
    select l.run, min(l.at) as "startedAt", max(l.at) filter (where l.state not in ('gestartet', 'cache')) as "endedAt",
      count(*) as events, count(*) filter (where l.state = 'fehler') as errors,
      count(*) filter (where l.state = 'uebersprungen') as skipped, sum(l.cost_cents) as "costCents"
    from app.reise_provider_log l where l.workspace_id = p_ws and l.event_key = p_event and l.run is not null
    group by l.run order by "startedAt" desc, l.run limit least(greatest(p_limit, 1), 100)
  ) r), '[]'::jsonb);
end $$;

create or replace function api.reise_tool_month_costs(p_user uuid, p_ws uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_object_agg(c.provider, c.total) from (
    select l.provider, sum(l.cost_cents) as total from app.reise_provider_log l
    where l.workspace_id = p_ws and l.at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
    group by l.provider
  ) c), '{}'::jsonb);
end $$;

create or replace function api.reise_tool_prune(p_user uuid, p_ws uuid, p_days integer) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if p_days is null or p_days not between 1 and 365 then raise exception 'invalid retention' using errcode = 'TK422'; end if;
  delete from app.reise_provider_log where workspace_id = p_ws and at < now() - make_interval(days => p_days);
end $$;

revoke all on all functions in schema api from public, anon, authenticated;
grant execute on all functions in schema api to service_role;
