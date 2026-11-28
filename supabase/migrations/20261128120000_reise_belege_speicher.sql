-- Belegdateien können personenbezogene Daten enthalten. Der Bucket bleibt
-- privat, ohne Client-Policies: Functions prüfen die Rolle und signieren
-- ausschließlich den Pfad des geprüften Arbeitsbereichs.

do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'Storage ist nicht vorhanden. Bucket reise-belege wurde nicht angelegt.';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('reise-belege', 'reise-belege', false, 11534336, array[
    'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'message/rfc822', 'text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'
  ])
  on conflict (id) do update set
    name = excluded.name,
    public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
end $$;
