-- Schlüssel der Werkzeuge (Duffel, openrouteservice …) im Vault des Arbeitsbereichs.
-- Nur Namen mit dem Präfix REISE_ sind hier erreichbar: Die Function „reise“ kommt so an keinen anderen
-- Schlüssel des Arbeitsbereichs. Der Owner setzt und löscht, gelesen wird nur für den Abruf (ab Editor).
-- Kein Wert steht je im Audit-Log oder in einer Antwort an den Browser.

create or replace function api.reise_key_names(p_user uuid, p_ws uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'viewer');
  return coalesce((select jsonb_object_agg(s.name, s.updated_at) from app.secrets s
    where s.workspace_id = p_ws and left(s.name, 6) = 'REISE_'), '{}'::jsonb);
end $$;

create or replace function api.reise_key_get(p_user uuid, p_ws uuid, p_name text) returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'editor');
  if p_name is null or p_name !~ '^REISE_[A-Z0-9_]{1,56}$' then raise exception 'invalid name' using errcode = 'TK422'; end if;
  return app.secret_read(p_ws, p_name);
end $$;

create or replace function api.reise_key_set(p_user uuid, p_ws uuid, p_name text, p_value text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_role(p_user, p_ws, 'owner');
  if p_name is null or p_name !~ '^REISE_[A-Z0-9_]{1,56}$' then raise exception 'invalid name' using errcode = 'TK422'; end if;
  if p_value is null or length(p_value) not between 8 and 500 or p_value ~ '\s' then
    raise exception 'invalid value' using errcode = 'TK422';
  end if;
  -- prüft die Rolle erneut, verschlüsselt im Vault und schreibt ins Audit-Log (ohne Wert)
  perform api.secret_set(p_user, p_ws, p_name, p_value, 'Schlüssel eines Reise-Werkzeugs');
end $$;

create or replace function api.reise_key_delete(p_user uuid, p_ws uuid, p_name text) returns void
language plpgsql security definer set search_path = '' as $$
declare vid uuid;
begin
  perform app.require_role(p_user, p_ws, 'owner');
  if p_name is null or p_name !~ '^REISE_[A-Z0-9_]{1,56}$' then raise exception 'invalid name' using errcode = 'TK422'; end if;
  delete from app.secrets where workspace_id = p_ws and name = p_name returning vault_id into vid;
  if vid is null then return; end if;
  delete from vault.secrets where id = vid;
  perform app.audit(p_user, p_ws, 'secret.delete', p_name, true, '{}');
end $$;

revoke all on all functions in schema api from public, anon, authenticated;
grant execute on all functions in schema api to service_role;
