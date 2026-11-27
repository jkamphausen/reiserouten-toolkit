-- =====================================================================
-- Reiserouten-Toolkit: Zwischenspeicher, Quellenstatus und Protokoll.
--
-- Schulwochen, Schulen, Gruppen und Optionen liegen als Dokumente des
-- Toolkits "reise" in app.documents. Diese drei Tabellen sind bewusst
-- keine Dokumente: Sie brauchen weder Versionen noch Live-Meldungen.
--
-- Wie überall: Schema app ohne Rechte, RLS erzwungen, Zugriff nur über
-- api-Funktionen, die nur die service_role (Edge Function) ausführen darf
-- und die Nutzer und Rolle selbst noch einmal prüfen.
-- Keine personenbezogenen Daten: Anfragen enthalten Koordinaten und Zeiten.
-- =====================================================================

create table app.reise_cache (
  provider   text not null check (provider ~ '^[a-z_]{1,40}$'),
  key        text not null check (length(key) <= 80),
  request    text not null check (length(request) <= 4000),
  response   jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (provider, key)
);

create table app.reise_provider_state (
  provider   text primary key check (provider ~ '^[a-z_]{1,40}$'),
  enabled    boolean not null default true,
  blocked_at timestamptz,
  reason     text,
  day        date,
  day_count  integer not null default 0,
  last_at    timestamptz,
  last_error text
);

create table app.reise_provider_log (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  workspace_id uuid,
  user_id      uuid,
  provider     text not null,
  job          text not null,
  request      text not null,
  status       integer,
  ms           integer not null,
  cached       boolean not null,
  ok           boolean not null,
  message      text not null
);
create index on app.reise_provider_log (at desc);

do $$
declare t text;
begin
  foreach t in array array['reise_cache', 'reise_provider_state', 'reise_provider_log'] loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);
    execute format('revoke all on app.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- Zwischenspeicher
-- ---------------------------------------------------------------------
create or replace function api.reise_cache_get(p_user uuid, p_ws uuid, p_provider text, p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return (select jsonb_build_object('response', c.response, 'at', c.fetched_at)
            from app.reise_cache c where c.provider = p_provider and c.key = p_key);
end $$;

create or replace function api.reise_cache_put(p_user uuid, p_ws uuid, p_provider text, p_key text, p_request text, p_response jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if pg_column_size(p_response) > 2000000 then raise exception 'response too large' using errcode = 'TK422'; end if;
  insert into app.reise_cache (provider, key, request, response) values (p_provider, p_key, left(p_request, 4000), p_response)
  on conflict (provider, key) do update set request = excluded.request, response = excluded.response, fetched_at = now();
end $$;

-- ---------------------------------------------------------------------
-- Abfragelimit: reserviert den nächsten freien Zeitpunkt (Mindestabstand)
-- und zählt die Abfragen des Tages. Eine Zeile je Quelle, gesperrt beim
-- Schreiben – auch zwei gleichzeitige Aufträge halten den Abstand ein.
-- ---------------------------------------------------------------------
create or replace function api.reise_claim(p_user uuid, p_ws uuid, p_provider text, p_interval_ms integer, p_day_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s app.reise_provider_state; slot timestamptz; today date := (now() at time zone 'utc')::date;
begin
  perform app.require_role(p_user, p_ws, 'editor');
  insert into app.reise_provider_state (provider) values (p_provider) on conflict do nothing;
  select * into s from app.reise_provider_state where provider = p_provider for update;
  if s.day is distinct from today then s.day := today; s.day_count := 0; end if;
  if s.day_count >= p_day_limit then
    update app.reise_provider_state set day = s.day, day_count = s.day_count where provider = p_provider;
    return jsonb_build_object('ok', false, 'waitMs', 0, 'count', s.day_count);
  end if;
  slot := greatest(now(), coalesce(s.last_at, now() - interval '1 day') + make_interval(secs => greatest(p_interval_ms, 0) / 1000.0));
  update app.reise_provider_state set day = s.day, day_count = s.day_count + 1, last_at = slot where provider = p_provider;
  return jsonb_build_object('ok', true, 'waitMs', ceil(extract(epoch from slot - now()) * 1000)::int, 'count', s.day_count + 1);
end $$;

-- Quelle hat blockiert: Modul aus, bis es jemand von Hand wieder einschaltet.
create or replace function api.reise_block(p_user uuid, p_ws uuid, p_provider text, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  insert into app.reise_provider_state (provider, enabled, blocked_at, reason, last_error)
  values (p_provider, false, now(), left(p_reason, 200), left(p_reason, 200))
  on conflict (provider) do update set enabled = false, blocked_at = now(), reason = excluded.reason, last_error = excluded.last_error;
  perform app.audit(p_user, p_ws, 'reise.provider_blocked', p_provider, true, jsonb_build_object('reason', left(p_reason, 200)));
end $$;

create or replace function api.reise_provider_set(p_user uuid, p_ws uuid, p_provider text, p_enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'owner');
  insert into app.reise_provider_state (provider, enabled) values (p_provider, p_enabled)
  on conflict (provider) do update set enabled = p_enabled, blocked_at = null, reason = null;
  perform app.audit(p_user, p_ws, 'reise.provider_set', p_provider, true, jsonb_build_object('enabled', p_enabled));
end $$;

create or replace function api.reise_states(p_user uuid, p_ws uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_object_agg(s.provider, jsonb_build_object('enabled', s.enabled, 'blockedAt', s.blocked_at, 'reason', s.reason,
            'day', s.day, 'count', s.day_count, 'lastAt', s.last_at, 'lastError', s.last_error)) from app.reise_provider_state s), '{}'::jsonb);
end $$;

-- ---------------------------------------------------------------------
-- Protokoll je Anbieterabfrage (höchstens 5000 Zeilen)
-- ---------------------------------------------------------------------
create or replace function api.reise_log(p_user uuid, p_ws uuid, p_provider text, p_job text, p_request text, p_status integer,
                                         p_ms integer, p_cached boolean, p_ok boolean, p_message text)
returns void language plpgsql security definer set search_path = '' as $$
declare n bigint;
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  insert into app.reise_provider_log (workspace_id, user_id, provider, job, request, status, ms, cached, ok, message)
  values (p_ws, p_user, left(p_provider, 40), left(p_job, 200), left(p_request, 2000), p_status, p_ms, p_cached, p_ok, left(p_message, 300))
  returning id into n;
  delete from app.reise_provider_log where id <= n - 5000;
  if not p_ok then update app.reise_provider_state set last_error = left(p_message, 200) where provider = p_provider; end if;
end $$;

create or replace function api.reise_logs(p_user uuid, p_ws uuid, p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.id desc) from (
    select l.id, l.at, l.provider, l.job, l.request, l.status, l.ms, l.cached, l.ok, l.message
      from app.reise_provider_log l where l.workspace_id = p_ws order by l.id desc limit least(greatest(p_limit, 1), 500)) x), '[]'::jsonb);
end $$;

revoke all on all functions in schema api from public, anon, authenticated;
grant execute on all functions in schema api to service_role;
