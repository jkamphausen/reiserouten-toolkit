# Reiserouten-Toolkit SchulBrücke – Plan (freigegeben am 27.11.2026: eigenes Repo, MIT)

Probierwerkzeug: Anreise aller Schulen einer Schulwoche durchrechnen – Verbindungen,
Vergleichspreise Bahn / Fernbus / Flug, daneben das Erasmus-Budget. Keine KI im Toolkit,
kein Buchen, keine personenbezogenen Daten, kein Umgehen von Bot-Schutz.

## Vorprüfung Transitous (26.11.2026)

- Bedingungen (transitous.org/api): quelloffen, nicht kommerziell, geringe Last; leichtes Testen
  vor Veröffentlichung erlaubt. Pflicht: User-Agent mit Name, Version, Kontakt; sichtbarer Link auf
  transitous.org/sources und OpenStreetMap-Hinweis; über 720 `plan`-Anfragen / 24 h nur nach Absprache.
- API: `/api/v6/plan` (MOTIS 2), wichtig: `arriveBy`, `searchWindow`, `transitModes`, `pageCursor`.
- Test (Ersatztag So 06.12.2026, Ankunft bis 18 Uhr, Ziel Lübeck-Travemünde Strand):
  Krakau 18 Verbindungen (alle mit FlixBus), Budapest 15 (beste Bahn 19 h 12, 3 Umstiege),
  Lyon 27 (beste Bahn 15 h 53, 5 Umstiege).
- Folgen: Bahn und Fernbus getrennt abfragen (4 Abfragen je Gruppe); Fernbus schon in Stufe 1 mit
  echten Verbindungen; Transitous liefert keine Preise; September 2027 liegt außerhalb des Fahrplans,
  der Probelauf rechnet mit Ersatztagen (F8).

## Einbettung in den Stack (statt eigenständigem Python-Projekt)

| Teil | Wo | Wie |
| --- | --- | --- |
| Oberfläche | `reiserouten-toolkit.html`, eine Datei wie die anderen Toolkits | in der Toolkits-Shell unter `/reise`, Routen im Hash, Karte mit Leaflet |
| Daten | Supabase, Dokumente des Toolkits `reise` | Arten: `event`, `school`, `group`, `option` (Preise liegen an der Option) |
| Rechnen und Abfragen | Edge Function `reise` (TypeScript) | Budget, Schätzung, Vergleich, Vorschlagstext, Excel, Anbieterabfragen – eine Stelle für Oberfläche und MCP |
| Zwischenspeicher, Protokoll, Quellenstatus | eigene Tabellen im Schema `app` (neue Migration) | nicht als Dokumente, damit sie weder Versionen noch Live-Meldungen erzeugen |
| Reactor | `reiseReactor.ts` in der Shell | Abgleich wie bei den anderen Toolkits plus Aufruf der Arbeitsschritte |
| MCP-Server | Node/TypeScript, stdio | meldet sich mit einem Nutzer an und ruft dieselbe Edge Function auf; 16 Werkzeuge |
| Konfiguration | JSON-Dateien neben der Function | `erasmus_2027.json`, `preisregeln.json`, `quellen.json`, Flughafenliste |
| Geheimnisse | lokale `.env` bzw. Function-Secrets | Kontaktadresse für den User-Agent, MCP-Zugang |

Zero Trust bleibt: Der Browser spricht nur über den Reactor mit der Function; die Function prüft
Login, Rolle und Eingaben; jeder Preis braucht Quelle, Abfragezeit und Status, sonst wird er
abgelehnt (Prüfung in der Function und als `NOT NULL`-Regel im Datenmodell der Option).

Anbieterabfragen laufen auf dem Server, nicht im Browser: nur dort lassen sich User-Agent,
Abfragelimit (1/s, Tageszähler), Zwischenspeicher und Protokoll an einer Stelle durchsetzen.

## Aufbau

```
reiserouten-toolkit/            (eigenes Repo, veröffentlichbar)
  reiserouten-toolkit.html      Oberfläche
  supabase/functions/reise/     index.ts (Login, Rolle, Speicher)
  supabase/functions/_shared/reise/   rechnen, tabelle, modell, quellen, werkzeuge, vergleich, config/*.json
  supabase/migrations/          Tabellen cache, provider_log, provider_state
  mcp/                          MCP-Server (Node), .env.example
  beispiel/schulen.csv          erfundene Schulen aus mindestens vier Ländern
  tests/                        Haversine, Bänder, Budget, Schätzung, Zwischenspeicher; Anbieter nur gegen Aufzeichnungen
  README.md  LICENSE
unified-toolkits/               übernimmt per `npm run sync` HTML, Function und Migration; dazu reiseReactor.ts
```

## Daten

- `event`: Name, Zielort, Koordinaten, Zielbahnhof, Zielflughäfen, An-/Abreisetag, späteste Ankunft, früheste Abfahrt
- `school`: Name, Ort, Land, Koordinaten, Startbahnhof, nächste Flughäfen, bestätigt
- `group`: Schule, Schulwoche, Schüler:innen, Begleitungen, Altersgruppen, Zusatztag, Luftlinie, Band, Budget grün / nicht grün, Grenzwarnung
- `option`: Gruppe, Richtung, Verkehrsmittel, Abfahrt, Ankunft, Dauer, Umstiege, Teilstrecken, Anbieter, gewählt, Ersatztag,
  `prices[]`: gesamt, pro Person, Quelle, Abfragezeit, Status, Buchungslink
- Tabellen: `reise_cache` (Quelle, Schlüssel, Antwort, Zeit), `reise_provider_log`, `reise_provider_state`
  (`reise_runs` entfällt: `run_event` setzt über `after` und den Zwischenspeicher fort)

Preisstatus: `schaetzung`, `abgefragt`, `hochgerechnet`, `manuell`, `nicht_veroeffentlicht`, `nicht_verfuegbar`.

## Abweichungen vom Auftrag

- TypeScript statt Python, Supabase statt SQLite (Vorgabe: bestehender Stack).
- Orte auflösen über die Geocoding-Schnittstelle von Transitous.
- Flughäfen aus einer beigelegten Liste (OurAirports, gemeinfrei), nächste per Luftlinie.
- „Ohne Netz“ heißt: Quelle aus oder nicht erreichbar, Ergebnis kommt aus dem Zwischenspeicher in der Datenbank.

## Reihenfolge

Datenmodell und Import → Budget → Routing mit Zwischenspeicher → Vergleich und Export → MCP-Server →
Oberfläche → Reisevorschlag → Karte.

## Offen

1. Kontaktadresse für den User-Agent.
2. Lizenz (Vorschlag MIT).
3. Pauschalen gegen den Programmleitfaden 2027 prüfen, Quelle in der Konfiguration vermerken.
4. Veröffentlichung: Transitous verlangt quelloffenen Code. `unified-toolkits` ist privat; deshalb liegt
   alles Reise-Spezifische im eigenen Repo und wird in die Shell übernommen.

## Für später gemerkt

- **Zuordnung Schule ↔ Ort (27.11.2026):** Ausrechnen, welche Schule an welcher Schulwoche günstiger anreist
  (Kosten und Reisezeit je Schule für jeden Zielort, als Hilfe bei der Verteilung der Schulen auf die Wochen).
  Noch nicht gebaut.
- **Reisekosten vergangener Jahre (27.11.2026):** Der Auftraggeber liefert bei Gelegenheit eine Übersicht.
  Damit die Preisschätzung (`preisregeln.json`) abgleichen – der erste Vergleich mit bahn.de zeigte, dass sie
  für Gruppen im Inland deutlich zu hoch liegt (Euskirchen–Stuttgart, 7 Reisende: bahn.de ab 139,93 €).
- **Ersatztag verfeinern:** bei Rückgriff den spätesten gleichen Wochentag nehmen, den die Quelle noch kennt,
  Ferienwochen meiden, mehrere gleiche Wochentage vergleichen. Wartet auf Freigabe (kostet Abfragen).
