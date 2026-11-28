-- Änderungen an gelesenen Belegen und ihren Preisen, je Arbeitsbereich.

create table app.reise_correction (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references app.workspaces(id) on delete cascade,
  user_id uuid references auth.users on delete set null,
  at timestamptz not null default now(),
  receipt text not null check (receipt ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  fare text check (fare ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  kind text not null check (kind in ('feld', 'neu', 'geloescht', 'beleg', 'zuordnung')),
  field text check (field ~ '^[A-Za-z]{1,40}$'),
  origin text not null check (origin in ('ki', 'tabelle', 'hand')),
  confidence numeric check (confidence between 0 and 1),
  receipt_type text not null check (receipt_type in ('ticket', 'rechnung', 'buchung', 'angebot', 'liste', 'abrechnung', 'unbekannt')),
  "before" jsonb check (octet_length("before"::text) <= 4000),
  "after" jsonb check (octet_length("after"::text) <= 4000),
  hints jsonb not null default '[]'::jsonb check (jsonb_typeof(hints) = 'array' and octet_length(hints::text) <= 4000)
);
create index reise_correction_workspace_idx on app.reise_correction (workspace_id, id desc);
alter table app.reise_correction enable row level security;
alter table app.reise_correction force row level security;
revoke all on app.reise_correction from public, anon, authenticated, service_role;

create or replace function api.reise_correction_add(p_user uuid, p_ws uuid, p_entries jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  art text;
  feld text;
  herkunft text;
  vorher jsonb;
  nachher jsonb;
  preiswerte jsonb;
  werttyp text;
  werttypen text[];
  konfidenz numeric;
  hinweise jsonb;
  keys constant text[] := array['beleg', 'preis', 'art', 'feld', 'vorher', 'nachher',
    'herkunft', 'konfidenz', 'hinweise', 'belegTyp'];
  preisfelder constant text[] := array['school', 'event', 'ziel', 'dir', 'mode', 'von', 'nach', 'betrag',
    'waehrung', 'jugendliche', 'erwachsene', 'tarif', 'gruppentarif', 'buchungsdatum', 'reisedatum',
    'seite', 'route', 'besonderheit', 'zaehlt'];
  belegfelder constant text[] := array['typ', 'summe', 'waehrung', 'abzug'];
  wertfelder constant text[] := array['dir', 'mode', 'betrag', 'waehrung'];
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if jsonb_typeof(p_entries) is distinct from 'array' then
    raise exception 'Korrekturen als Liste erwartet.' using errcode = 'TK422';
  end if;
  if jsonb_array_length(p_entries) > 50 then
    raise exception 'Höchstens 50 Korrekturen pro Aufruf.' using errcode = 'TK422';
  end if;

  for entry in select value from jsonb_array_elements(p_entries) loop
    if jsonb_typeof(entry) <> 'object' or not entry ?& keys or entry - keys <> '{}'::jsonb then
      raise exception 'Korrekturfelder ungültig.' using errcode = 'TK422';
    end if;
    if jsonb_typeof(entry->'beleg') <> 'string' or (entry->>'beleg') !~ '^[A-Za-z0-9_.:-]{1,120}$'
       or (entry->'preis' <> 'null'::jsonb and
          (jsonb_typeof(entry->'preis') <> 'string' or (entry->>'preis') !~ '^[A-Za-z0-9_.:-]{1,120}$'))
       or (entry->'feld' <> 'null'::jsonb and
          (jsonb_typeof(entry->'feld') <> 'string' or (entry->>'feld') !~ '^[A-Za-z]{1,40}$'))
       or jsonb_typeof(entry->'art') <> 'string'
       or jsonb_typeof(entry->'herkunft') <> 'string' or (entry->>'herkunft') not in ('ki', 'tabelle', 'hand')
       or jsonb_typeof(entry->'belegTyp') <> 'string'
       or (entry->>'belegTyp') not in ('ticket', 'rechnung', 'buchung', 'angebot', 'liste', 'abrechnung', 'unbekannt') then
      raise exception 'Korrekturkennung, Art oder Herkunft ungültig.' using errcode = 'TK422';
    end if;
    if jsonb_typeof(entry->'konfidenz') not in ('null', 'number') then
      raise exception 'Konfidenz ungültig.' using errcode = 'TK422';
    end if;
    konfidenz := (entry->>'konfidenz')::numeric;
    if konfidenz not between 0 and 1 then
      raise exception 'Konfidenz ungültig.' using errcode = 'TK422';
    end if;

    art := entry->>'art';
    feld := entry->>'feld';
    herkunft := entry->>'herkunft';
    vorher := entry->'vorher';
    nachher := entry->'nachher';
    hinweise := entry->'hinweise';
    if octet_length(vorher::text) > 4000 or octet_length(nachher::text) > 4000
       or octet_length(hinweise::text) > 4000 or jsonb_typeof(hinweise) <> 'array' then
      raise exception 'Korrekturwerte oder Hinweise ungültig.' using errcode = 'TK422';
    end if;
    if jsonb_array_length(hinweise) > 10
       or exists (select 1 from jsonb_array_elements(hinweise) h(value) where jsonb_typeof(h.value) <> 'string') then
      raise exception 'Korrekturhinweise ungültig.' using errcode = 'TK422';
    end if;
    if (art = 'beleg') is distinct from (entry->>'preis' is null) then
      raise exception 'Preiskennung passt nicht zur Korrekturart.' using errcode = 'TK422';
    end if;

    case art
      when 'feld', 'beleg' then
        if feld is null or (art = 'feld' and (not (feld = any(preisfelder)) or herkunft = 'hand'))
           or (art = 'beleg' and (not (feld = any(belegfelder)) or herkunft <> 'ki')) then
          raise exception 'Ungültige Feldkorrektur.' using errcode = 'TK422';
        end if;
        werttyp := case
          when feld in ('betrag', 'jugendliche', 'erwachsene', 'seite', 'summe', 'abzug') then 'number'
          when feld in ('gruppentarif', 'zaehlt') then 'boolean'
          else 'string'
        end;
        werttypen := array[werttyp];
        if feld in ('school', 'event', 'ziel', 'seite', 'gruppentarif', 'buchungsdatum', 'besonderheit', 'summe', 'abzug')
           or (art = 'beleg' and feld = 'waehrung') then
          werttypen := werttypen || array['null'];
        end if;
        if not (jsonb_typeof(vorher) = any(werttypen)) or not (jsonb_typeof(nachher) = any(werttypen)) then
          raise exception 'Werttyp passt nicht zum Korrekturfeld.' using errcode = 'TK422';
        end if;
      when 'neu', 'geloescht' then
        if feld is not null or (art = 'neu' and (vorher <> 'null'::jsonb or herkunft <> 'hand'))
           or (art = 'geloescht' and (nachher <> 'null'::jsonb or herkunft = 'hand')) then
          raise exception 'Ungültige Preisänderung.' using errcode = 'TK422';
        end if;
        preiswerte := case when art = 'neu' then nachher else vorher end;
        if jsonb_typeof(preiswerte) <> 'object' or not preiswerte ?& wertfelder
           or jsonb_typeof(preiswerte->'dir') is distinct from 'string'
           or (preiswerte->>'dir') not in ('hin', 'rueck', 'beide')
           or jsonb_typeof(preiswerte->'mode') is distinct from 'string'
           or (preiswerte->>'mode') not in ('bahn', 'fernbus', 'flug', 'reisebus', 'pkw', 'sonstig')
           or jsonb_typeof(preiswerte->'betrag') is distinct from 'number'
           or jsonb_typeof(preiswerte->'waehrung') is distinct from 'string'
           or (preiswerte->>'waehrung') !~ '^[A-Z]{3}$'
           or (art = 'neu' and preiswerte - wertfelder <> '{}'::jsonb)
           or (art = 'geloescht' and (jsonb_typeof(preiswerte->'geprueft') is distinct from 'boolean'
             or preiswerte - (wertfelder || array['geprueft']) <> '{}'::jsonb)) then
          raise exception 'Ungültige Preiswerte.' using errcode = 'TK422';
        end if;
      when 'zuordnung' then
        if feld is distinct from 'school' or herkunft <> 'ki' or nachher <> 'null'::jsonb
           or jsonb_typeof(vorher) <> 'object' or vorher - array['schule', 'ort', 'land'] <> '{}'::jsonb then
          raise exception 'Ungültige Zuordnungsmerkmale.' using errcode = 'TK422';
        end if;
        if exists (
          select 1 from jsonb_each(vorher) v(key, value)
          where jsonb_typeof(v.value) <> 'string' or length(v.value #>> '{}') not between 1 and 120
             or (v.key = 'land' and (v.value #>> '{}') !~ '^[A-Z]{2}$')
        ) then
          raise exception 'Ungültige Zuordnungsmerkmale.' using errcode = 'TK422';
        end if;
      else
        raise exception 'Unbekannte Korrekturart.' using errcode = 'TK422';
    end case;

    insert into app.reise_correction
      (workspace_id, user_id, receipt, fare, kind, field, origin, confidence, receipt_type, "before", "after", hints)
    values (p_ws, p_user, entry->>'beleg', entry->>'preis', art, feld, herkunft, konfidenz, entry->>'belegTyp',
      vorher, nachher, hinweise);
  end loop;
end $$;

create or replace function api.reise_corrections(p_user uuid, p_ws uuid, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  if p_limit is null or p_limit not between 1 and 1000 then
    raise exception 'Limit muss zwischen 1 und 1000 liegen.' using errcode = 'TK422';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'at', c.at, 'beleg', c.receipt, 'preis', c.fare, 'art', c.kind, 'feld', c.field,
      'vorher', c."before", 'nachher', c."after", 'herkunft', c.origin, 'konfidenz', c.confidence,
      'hinweise', c.hints, 'belegTyp', c.receipt_type
    ) order by c.id desc)
    from (select * from app.reise_correction where workspace_id = p_ws order by id desc limit p_limit) c
  ), '[]'::jsonb);
end $$;

revoke all on function api.reise_correction_add(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function api.reise_corrections(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function api.reise_correction_add(uuid, uuid, jsonb) to service_role;
grant execute on function api.reise_corrections(uuid, uuid, integer) to service_role;
