# Reiserouten-Toolkit SchulBrücke (Prototyp)

Rechnet für eine Projektwoche die Anreise aller Schulen durch: Verbindungen, Vergleichspreise für Bahn,
Fernbus und Flug nebeneinander, daneben das Erasmus-Budget. Ein Probierwerkzeug, kein Produkt.

## Grundsätze

1. **Keine KI im Toolkit.** Auswahl, Sortierung, Schätzung und Texte entstehen aus festen Regeln und Vorlagen (`config/*.json`). Die Toolkits-Shell kann zusätzlich eine abschaltbare KI-Recherche für Preise anbieten. Das Toolkit kennt dafür nur den Preisstatus `ki` und zeigt den Knopf nur, wenn die Shell die Funktion bereitstellt; der Aufruf, der Schlüssel und die Kostenkontrolle liegen in der Shell, nicht in diesem Repo.
2. **Jeder Arbeitsschritt ist ein MCP-Werkzeug** – und geht genauso über die Oberfläche. Beide rufen dieselbe Stelle auf.
3. **Jeder Betrag trägt Quelle, Abfragezeit und Status.** Ein Preis ohne diese drei Angaben wird nicht gespeichert (`modell.ts`).
4. **Datenschutz:** Felder für Personennamen gibt es nicht. Belegdateien können personenbezogene Daten enthalten und
   liegen im privaten Speicher des Arbeitsbereichs. Nur Mitglieder können sie über die Function abrufen.
   Beim Löschen des Belegs wird die Datei mitgelöscht. Das Toolkit bucht, bezahlt und versendet keine Nachrichten.
5. **Kein Umgehen von Bot-Schutz.** Weist eine Quelle Abfragen ab (403, 429, Sperrseite), schaltet sich ihr Modul ab und meldet das.

## Aufbau

Das Toolkit ist Teil der Toolkits-Shell (`unified-toolkits`) und nutzt deren Supabase.

| Teil | Wo | Aufgabe |
| --- | --- | --- |
| Oberfläche | `reiserouten-toolkit.html` | eine Datei wie die anderen Toolkits; in der Shell unter `/reise` |
| Edge Function | `supabase/functions/reise/` | prüft Login, Rolle und Eingaben; einziger Weg zu Daten und Quellen |
| Logik | `supabase/functions/_shared/reise/` | `rechnen` (Luftlinie, Budget, Schätzung), `tabelle` (CSV, Excel), `modell` (Prüfregeln), `quellen` (Module), `werkzeuge` (Arbeitsschritte), `vergleich` (Ampel, Export, Vorschlag) |
| Konfiguration | `supabase/functions/_shared/reise/config/` | Pauschalen je Programmjahr, Preisregeln, Quellen und Einstellungen, Textvorlage, Flughäfen |
| Datenbank | `supabase/migrations/` | Zwischenspeicher, Quellenstatus, Protokoll |
| MCP-Server | `mcp/server.mjs` | meldet sich als Nutzer an und ruft die Edge Function auf (stdio) |
| Tests | `tests/` | ohne Netz und ohne Datenbank; Anbieter nur gegen Aufzeichnungen |

Projektwochen, Schulen, Gruppen und Optionen sind Dokumente des Toolkits `reise` (Arten `event`, `school`,
`group`, `option`; Preise liegen an der Option). Der Browser liest sie über den Reactor der Shell und
bekommt Änderungen live. Geschrieben wird nie direkt: Jede Änderung ist ein Arbeitsschritt der Function,
die jedes Objekt prüft. Anbieterabfragen laufen nur auf dem Server, weil sich User-Agent, Abfragelimit,
Zwischenspeicher und Protokoll nur dort an einer Stelle durchsetzen lassen.

## Installation und Start

Voraussetzung: Die Toolkits-Shell liegt neben diesem Ordner (`../unified-toolkits`) und läuft mit Supabase
(siehe deren README). Node ab 22.18.

```sh
# 1. Toolkit, Edge Function und Migration in die Shell übernehmen
cd ../unified-toolkits
npm run sync
supabase migration up            # einmal je neuer Migration

# 2. Kontaktadresse für Transitous eintragen (Pflicht laut https://transitous.org/api/)
cp ../reiserouten-toolkit/supabase/functions/.env.example supabase/functions/.env
#    REISE_CONTACT=… setzen, dann Supabase neu starten:
supabase stop && npm run db:start

# 3. Shell starten und /reise öffnen
npm run start
```

Ohne `REISE_CONTACT` bleibt das Transitous-Modul aus: Budget, Schätzungen, Handpreise, Vergleich und Export
gehen, Verbindungen und Ortssuche nicht. Die Oberfläche zeigt den Grund unter „Werkzeuge“.

Nach Änderungen an der Function genügt `npm run sync`; lädt die lokale Edge Runtime den neuen Stand nicht
von selbst, hilft `docker restart supabase_edge_runtime_unified-toolkits`.

### Ablauf in der Oberfläche

1. Projektwoche anlegen: Vorlage wählen oder Name, Zielort und Termine eintragen. Koordinaten, Zielbahnhof und
   Flughäfen sucht das Toolkit beim Speichern selbst (erster Treffer); „Ort suchen“ zeigt die Auswahl.
2. Schulen importieren (CSV oder Excel). Das Budget entsteht schon beim Import. Fehlende Schulorte werden
   automatisch zugeordnet und bleiben als „bitte prüfen“ offen.
3. „Alles berechnen“. Schulen ohne Koordinaten werden dabei automatisch zugeordnet (erster Treffer im
   angegebenen Land) und bleiben als „Ort bestätigen“ markiert, bis jemand die Zuordnung geprüft hat.
   Der Lauf zeigt je Gruppe, was gelang und was nicht.
4. Stimmt eine Zuordnung nicht: in der Schule „Ort auflösen und bestätigen“.
5. In der Schule: Vorschlag wählen, Preis von Hand eintragen, Reisevorschlag als Entwurf öffnen.
6. Vergleich als Excel, Karte.

### Importdatei

Feste Spalten, Kopfzeile Pflicht, Trennzeichen `;` oder `,`:

```
schule;ort;land;schueler;begleitungen;altersgruppen;zusatztag;lat;lon
```

`land` zweistellig (PL, FR …), `zusatztag` 0 oder 1, `lat`/`lon` optional. Fehlerhafte Zeilen werden einzeln
gemeldet, der Rest wird übernommen. Beispiel mit erfundenen Schulen aus sieben Ländern: `beispiel/schulen.csv`.
Bitte trage keine Personennamen in freie Textfelder ein. Originalbelege können solche Angaben enthalten und
sind im privaten Speicher nur für Mitglieder des Arbeitsbereichs abrufbar.

### Belege

Drei getrennte Bereiche: „Belege ablegen“ (`#/ablage`) nimmt Dateien an und zeigt nur, was noch läuft oder
Korrektur braucht. Die „Belegsuche“ (`#/belege`) listet alle erfassten Belege mit ihren gespeicherten Preisen.
Die „Analyse“ (`#/analyse`) zeigt die Prognose je Projektwoche gegen das Budget, die Auswertung der Belegpreise
und die Entwicklung der Erasmus-Pauschalen (`config/erasmus_verlauf.json`, Programme Guides 2021–2026).

Abgelegt werden PDF, Bild, E-Mail, CSV und XLSX mit bis zu 11 MiB je Datei. Die Function
prüft Größe, Signatur und Prüfsumme des Uploads, bevor ein Beleg entsteht. Derselbe Hash wird wiedererkannt.
Abruf-Token für Originale gelten fünf Minuten. Tabellen lassen sich aus dem Speicher einlesen, Preise werden
in der Prüfliste freigegeben. „Beleg und Datei löschen“ entfernt auch zugehörige Belegpreise. In der
Projektwoche zeigt die Aufbewahrungsfrist anhand der Schlusszahlung an, bis wann Originale aufzubewahren sind.
Über MCP lädt `receipt_put_file` eine lokale Datei hoch und legt den Beleg an.
Fehlende Schulen und Ziele werden bei ungeprüften Preisen desselben Belegs aus einem zugeordneten Preis ergänzt.
Die Analyse zeigt Korrekturen an gelesenen Belegen ohne Freitext und Buchungsnummern, auch abrufbar über `receipt_corrections`.

## MCP-Server in Claude einbinden

```sh
npm install
cp mcp/.env.example mcp/.env     # Adresse, anon-Schlüssel, Nutzer und Passwort eintragen
```

Claude Code:

```sh
claude mcp add reiserouten -- node /voller/pfad/reiserouten-toolkit/mcp/server.mjs
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "reiserouten": { "command": "node", "args": ["/voller/pfad/reiserouten-toolkit/mcp/server.mjs"] } } }
```

Der Server braucht einen Nutzer der Toolkits mit Schreibrecht. Er hat keine eigenen Rechte: Alles, was er
tut, prüft die Edge Function wie bei jedem anderen Nutzer.

| Werkzeug | Zweck | Ändert Daten |
| --- | --- | --- |
| `list_events` | Projektwochen auflisten | nein |
| `upsert_event` | Projektwoche anlegen oder ändern | ja |
| `import_groups` | Schulen und Gruppen aus CSV oder Excel einlesen | ja |
| `list_groups` | Gruppen einer Projektwoche mit Stand der Berechnung | nein |
| `resolve_place` | Ort in Koordinaten, Bahnhöfe und Flughäfen auflösen | nein |
| `confirm_place` | Zuordnung für eine Schule festschreiben | ja |
| `compute_budget` | Erasmus-Budget für eine Gruppe oder die ganze Projektwoche | ja |
| `search_connections` | Verbindungen für Gruppe, Richtung und Verkehrsmittel suchen | ja |
| `fetch_prices` | Preise für eine Option bei einer Quelle abrufen | ja |
| `set_manual_price` | Preis von Hand eintragen | ja |
| `compare_event` | Vergleichsliste einer Projektwoche liefern | nein |
| `analysis` | Prognose je Projektwoche gegen das Budget und Entwicklung der Erasmus-Pauschalen | nein |
| `select_option` | Option als Vorschlag markieren | ja |
| `render_proposal` | Reisevorschlag für eine Schule als Text erzeugen | nein |
| `export_event` | Vergleichsliste als Excel schreiben | nein |
| `provider_status` | Quellen, Limits, letzter Fehler, an oder aus | nein |
| `run_event` | Sammelauftrag: Budget, Verbindungen und Preise für alle Gruppen | ja |

Antworten sind JSON. Der Fehler einer Quelle bricht nichts ab: Der Grund steht im jeweiligen Schritt und an
der Gruppe. `run_event` meldet den Fortschritt je Gruppe und lässt sich mit `after` fortsetzen.

## Datenquellen

Das Register steht in `supabase/functions/_shared/reise/config/quellen.json`. Es enthält Kategorie,
Rechtsstatus, Schalter und Limits. Transitous liefert Fahrpläne und Ortsvorschläge, `formel` berechnet
Schätzpreise. `tarifregel` berechnet Nahverkehrspauschalen aus der Preistabelle. `links` und `manuell` sind Helfer.
Duffel, SerpApi Flights, RegioJet und inoffizielle Werkzeuge sind in der Voreinstellung aus. Die KI-Recherche wird separat
in der Shell aufgerufen.

| Werkzeug | Liefert | Schlüssel | Limit im Toolkit |
|---|---|---|---|
| openrouteservice | Strecke und Fahrzeit für Pkw und Reisebus | [HeiGIT-Konto](https://account.heigit.org/manage/key) | 1.500 Anfragen pro Tag |
| Duffel | Flugangebote und Preise für bis zu neun Personen je Anfrage | [Duffel-Dashboard](https://dashboard.duffel.com) | 1.400 Anfragen pro Monat |
| SerpApi Flights | Preise aus Google Flights für eine Person je Anfrage | [SerpApi-Konto](https://serpapi.com/manage-api-key) | 240 Anfragen pro Monat |
| AeroDataBox | Ziele und tägliche Flugzahlen der vergangenen sieben Tage je Abflughafen | [RapidAPI, Tarif Basic](https://rapid.aerodatabox.com/pricing) | 60 Anfragen pro Monat |
| RegioJet | Verbindungen und Ab-Preise für Bahn und Fernbus | Kein Schlüssel | 100 Anfragen pro Tag |

Für DB Vendo gibt es kein Modul, weil die Nutzungsbedingungen der DB automatisierte Abfragen untersagen und
der DB API Marketplace keine Preise anbietet.

## Werkzeuge einzeln aufrufen

Der im Konzept genannte Aufruf `POST /tools/{id}/run` entspricht in diesem Stack der Aktion
`provider_run` der Edge Function `reise` und dem gleichnamigen MCP-Werkzeug. Ohne `input` verwendet
die Aktion das Beispiel des Werkzeugs. Mit `fresh: true` wird der Cache beim Lesen übersprungen.
Ein Arbeitsbereich kann Werkzeuge global schalten und den Schalter je Projektwoche überschreiben.

Für die Live-Anzeige ist `run_log` zur sekündlichen Abfrage vorgesehen. Eine vorab erzeugte
UUID als `run` erlaubt das Abfragen während des ersten Abschnitts. Fortsetzungen senden dieselbe
UUID und `after`. `log_detail` liefert Ein- und Ausgabe eines Ereignisses.

Das CLI nutzt dieselbe Anmeldung wie MCP (`mcp/.env`) und dieselbe Edge Function:

```sh
npm run toolkit -- tool list
npm run toolkit -- tool run transitous --von 52.52,13.405 --nach 53.55,9.99 --datum 2027-03-11 \
  --zeit 18:00 --richtung hin --verkehrsmittel bahn --personen 6,2 --woche ev-beispiel --frisch
```

Der Einzelaufruf gibt das Ergebnis als JSON aus, gefolgt von je einer JSON-Zeile pro Ereignis.

## Regeln

- **Luftlinie:** Haversine zwischen Ort der Schule und Zielort.
- **Erasmus-Budget:** Personen × Pauschale des Entfernungsbands, Green Travel und Non-Green Travel getrennt, Begleitungen
  zählen mit. Werte in `config/erasmus_2027.json`, unverändert gegenüber 2026 und geprüft am 27.11.2026 gegen den Programme Guide 2027
  (Version 1 vom 18.11.2026, Abschnitt Youth exchanges). Ein neues Jahr ist eine neue Datei.
- **Bandwarnung:** wenn die Luftlinie weniger als 10 km von einer Bandgrenze liegt.
- **Verbindungen:** Machbar heißt fristgerecht, mindestens 10 Minuten je Umstieg und höchstens 60 Minuten
  Wartezeit, wenn sie in die Nacht zwischen 23:00 und 05:00 fällt. Je Richtung und Verkehrsmittel werden bis zu
  drei machbare Verbindungen und zwei mit Verstoß gespeichert. Die Wertung nutzt Dauer plus 45 Minuten je Umstieg.
- **Vergleichsdatum:** Zuerst wird der Reisetag abgefragt, sofern er nicht vergangen ist. Danach folgen bis zu zwei
  Vergleichsdaten am gleichen Wochentag. Das verwendete Datum steht an der Option. Buchungslinks zeigen auf den Reisetag.
- **Reisetag:** Es zählen nur Verbindungen, die am Anreisetag ankommen bzw. am Abreisetag abfahren.
- **Zusatztag:** Mit Zusatztag zählen auch Ankunft am Vortag und Abfahrt am Folgetag, und Fahrten über Nacht
  stehen nicht mehr hinten.
- **Flug:** Unter 500 km Luftlinie entfällt er. Ab 500 km wird er geprüft, wenn die beste Bahnverbindung mindestens 12 Stunden braucht (je Projektwoche
  einstellbar) oder die Bahnsuche keine machbare Verbindung fand. Für bis zu drei Flughafenpaare im Radius von 250 km gilt die Dauer von Tür zu Tür. Paare mit mehr
  großen Flughäfen stehen zuerst, bei Gleichstand zählt die Dauer. Die Abschätzung prüft keine Flugpläne
  (`config/preisregeln.json` → `flugdauer`) und so gekennzeichnet.
- **Preisschätzung:** je Option immer vorhanden, nach `config/preisregeln.json` (Entfernung, Land, Verkehrsmittel).
- **Welcher Preis gilt:** Handeingabe vor abgefragtem Preis, Hochrechnung, Belegen, Tarifregel, KI-Recherche und Formel-Schätzung.
  `tarifregel` berechnet ohne Netz das günstigste anwendbare Pauschalticket aus
  `config/tarife_nahverkehr.json`. Die Formel-Schätzung bleibt an jeder Option erhalten.
- **Vergleich:** je Verkehrsmittel Hin- und Rückreise zusammen. Das Budget für Green Travel gilt für Bahn und Fernbus,
  das für Non-Green Travel für den Flug. Bei einer gewählten gemischten Reise gilt Green Travel, wenn mindestens
  eine der beiden Richtungen mit Bahn oder Fernbus zurückgelegt wird. Die Differenz zeigt Budget minus Preis der
  Empfehlung, bei einer gewählten gemischten Reise den Preis dieser Reise.
- **Zusätzliche Reisetage:** Bei Green Travel sind bis zu vier zusätzliche Reisetage förderfähig (individuelle Unterstützung).
  Das Toolkit berechnet dafür keinen Betrag.
- **Expensive Travel:** Deckt die maßgebliche Pauschale weniger als 70 % der ermittelten Kosten der Empfehlung,
  zeigt das Toolkit einen Prüfhinweis.
- **Ampel:** grün = Budget deckt die Bahn, gelb = deckt nur Fernbus oder Flug, rot = deckt nichts, grau = Daten fehlen.
- **DB-Gruppentarif:** ab 6 Personen Hinweis mit Link zur Gruppenseite von bahn.de, kein Live-Preis.

## Annahmen

- Läuft lokal, in der Toolkits-Shell mit lokalem Supabase.
- Daten kommen per CSV oder Excel, keine Anbindung an andere Systeme.
- Probelauf: SchulBrücke Lübeck, 19.–25.09.2027, Zielort Travemünde-Priwall (Knopf „Probelauf einsetzen“; Koordinaten prüfen).
- Erasmus-Pauschalen nach Programmleitfaden 2027.
- Flüge ab 12 Stunden Bahnreisezeit, je Projektwoche einstellbar.
- Zusätzlicher Reisetag je Gruppe einstellbar.

## Abweichungen vom Auftrag

- TypeScript und Supabase statt Python und SQLite, weil das Toolkit in den bestehenden Stack gehört.
- Fernbus erscheint schon in Stufe 1 mit echten Verbindungen (Transitous enthält FlixBus-Fahrpläne).
- Keine eigene Tabelle für Läufe: `run_event` setzt über `after` und den Zwischenspeicher fort.
- Orte werden über die Ortssuche von Transitous aufgelöst; Flughäfen kommen aus einer beigelegten Liste
  (OurAirports, gemeinfrei) und werden per Luftlinie zugeordnet.

## Bekannte Grenzen

- Die Tarifregel gilt für deutschen Nahverkehr und zählt alle Reisenden ab 15 Jahren zum vollen Preis.
  Feiertage und Halte ohne deutsche Länderkennung werden nicht berücksichtigt. Das Deutschland-Ticket fehlt
  als persönliches Monatsabo bewusst. Ungeprüfte Preisstände zum Fahrplanwechsel stehen am Tarifpreis.
- Ausländische Fahrpläne reichen oft nur wenige Wochen voraus: Für solche Strecken wird mit einem Vergleichsdatum gerechnet.
- Die offenen Bahn-Feeds für Rumänien und Bulgarien enden am 12.12.2026. Für spätere Fahrten dorthin wird
  mit Vergleichsdatum gerechnet (Stand der Angabe: Recherche vom 27.11.2026).
- Die Flix-Suche lässt sich nur mit Datum und Personenzahl vorbelegen; Start und Ziel sind dort zu wählen
  (Flix verlangt eigene Stadt-Kennungen). Der bahn.de-Link nennt alle Reisenden (Begleitungen als Erwachsene, Schüler:innen als Jugendliche 15–26).
- Wer in der Shell Schreibrecht hat, kann Reise-Dokumente über die allgemeine Function löschen, aber nicht
  ändern oder anlegen.

## Tests

```sh
npm test                                 # hier: Rechnen, Import, Zwischenspeicher, Sperre, ganzer Ablauf – ohne Netz
cd ../unified-toolkits && npm run test:api   # Server: Anmeldung, Rechte, Prüfungen
```

## Lizenz

MIT, siehe `LICENSE`. Flughafenliste: OurAirports (gemeinfrei). Fahrplandaten zur Laufzeit: Transitous und
seine Quellen; Karten- und Ortsdaten © OpenStreetMap-Mitwirkende.
