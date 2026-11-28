#!/usr/bin/env node
/**
 * MCP-Server des Reiserouten-Toolkits (stdio).
 *
 * Jedes Werkzeug ist ein Arbeitsschritt der Edge Function „reise“ – dieselben Schritte,
 * die auch die Oberfläche benutzt. Der Server meldet sich als normaler Nutzer an; Rechte,
 * Prüfungen, Abfragelimits und Protokoll liegen auf dem Server, nicht hier.
 *
 * Keine KI im Toolkit, kein Buchen, keine personenbezogenen Daten.
 * Zugang: mcp/.env (siehe mcp/.env.example), nie im Code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { call, putReceiptFile } from './client.mjs';

// ---------- Werkzeuge ----------
const str = (description) => ({ type: 'string', description });
const EVENT = str('ID der Projektwoche (aus list_events), z. B. ev-schulbruecke-luebeck-2027');
const RUN = str('UUID des Laufs. Vor dem Aufruf erzeugen oder aus der Antwort übernehmen.');
const FRESH = { type: 'boolean', description: 'Zwischenspeicher beim Lesen überspringen' };
const GROUP = str('ID der Gruppe (aus list_groups oder compare_event)');
const OPTION = str('ID der Reiseoption (aus search_connections oder compare_event → parts[].option)');
const OFFLINE = { type: 'boolean', description: 'true = nichts im Netz anfragen, nur den Zwischenspeicher verwenden' };
const PRICE_RULE = 'Jeder Preis in der Antwort trägt source (Quelle), at (Abfragezeit) und status. Rangfolge: manuell, abgefragt, hochgerechnet, beleg (aus Belegen), tarif (Tarifregel), ki, schaetzung. Preise ohne Betrag bleiben nicht_veroeffentlicht oder nicht_verfuegbar.';
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const enumOf = (...values) => ({ type: 'string', enum: values });
const nullable = (type) => ({ type: [type, 'null'] });
const BELEG = str('ID des Belegs');
const SHA256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const BELEG_ART = enumOf('pdf', 'bild', 'email', 'excel');
const FARE = str('ID des Belegpreises');
const WAEHRUNG = { type: ['string', 'null'], pattern: '^[A-Z]{3}$' };
const BELEG_DATEN = {
	bezeichnung: str('Kurze Bezeichnung ohne Dateinamen oder Namen von Personen'),
	typ: enumOf('ticket', 'rechnung', 'buchung', 'angebot', 'liste', 'abrechnung', 'unbekannt'),
	seiten: nullable('integer'), summe: nullable('number'), waehrung: WAEHRUNG
};

const TOOLS = [
	{ name: 'list_events', writes: false, description: 'Listet alle Projektwochen mit Zielort, Zeitraum, Anzahl Schulen und Personen. Erster Schritt, um die ID einer Projektwoche zu finden. Ändert nichts.', inputSchema: obj({}) },
	{
		name: 'upsert_event', writes: true,
		description: 'Legt eine Projektwoche an oder ändert sie. Neu: name, place, arrivalDate, departureDate angeben. Ohne lat/lon sucht das Werkzeug den Zielort selbst und übernimmt den ersten Treffer samt Bahnhof und Flughäfen (zur Auswahl vorher resolve_place aufrufen). Ändern: id und nur die geänderten Felder. Gibt die gespeicherte Projektwoche zurück.',
		inputSchema: obj({
			id: str('nur beim Ändern: ID der Projektwoche'), name: str('Name, z. B. „SchulBrücke Lübeck 2027“'), place: str('Zielort'),
			lat: { type: 'number' }, lon: { type: 'number' },
			station: { type: ['object', 'null'], description: 'Zielbahnhof {name, id, lat, lon} aus resolve_place, oder null', properties: { name: { type: 'string' }, id: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' } } },
			airports: { type: 'array', items: { type: 'string' }, description: 'Zielflughäfen als IATA-Kürzel, z. B. ["HAM"]' },
			arrivalDate: str('Anreisetag JJJJ-MM-TT'), departureDate: str('Abreisetag JJJJ-MM-TT'), latestArrival: str('späteste Ankunft HH:MM (Standard 18:00)'), earliestDeparture: str('früheste Abfahrt HH:MM (Standard 09:00)'),
			flightFromHours: { type: 'number', description: 'Flüge erst prüfen, wenn die Bahn so viele Stunden braucht (Standard 12)' }, programYear: { type: 'integer', description: 'Erasmus-Programmjahr (Standard: Jahr der Anreise)' },
			schlusszahlung: { ...nullable('string'), description: 'Datum der Schlusszahlung (JJJJ-MM-TT)' },
			zuschussBis60000: { type: 'boolean', description: 'Für Zuschüsse bis 60.000 EUR beträgt die Löschfrist drei Jahre' }
		})
	},
	{
		name: 'import_groups', writes: true,
		description: 'Liest Schulen und Gruppen einer Projektwoche aus einer CSV- oder Excel-Datei (path) oder aus CSV-Text (csv). Feste Spalten: schule; ort; land (zweistellig); schueler; begleitungen; altersgruppen; zusatztag (0/1); optional lat; lon. Keine Namen von Personen. Fehlerhafte Zeilen brechen den Import nicht ab: Die Antwort nennt imported, created, updated und errors[{line, message}]. Erneuter Import derselben Schule aktualisiert die Gruppe. Das Budget entsteht sofort; fehlende Orte werden automatisch zugeordnet und bleiben zur Prüfung offen. budgets meldet berechnete und offene Budgets.',
		inputSchema: obj({ event: EVENT, path: str('Pfad zu einer .csv- oder .xlsx-Datei auf diesem Rechner'), csv: str('CSV-Text statt einer Datei'), run: RUN }, ['event'])
	},
	{ name: 'list_groups', writes: false, description: 'Listet die Gruppen einer Projektwoche mit Schule, Personenzahl, Budget, Anzahl gespeicherter Optionen je Richtung und Verkehrsmittel, Hinweisen (notes) und den noch offenen Schritten (open). Benutzen, um zu sehen, was für welche Schule noch fehlt. Ändert nichts.', inputSchema: obj({ event: EVENT }, ['event']) },
	{
		name: 'resolve_place', writes: false,
		description: 'Löst einen Ort auf: Vorschläge für Koordinaten, Bahnhöfe (mit id) und die nächsten Flughäfen. Entweder school (ID der Schule) oder text (+ country) angeben. Speichert nichts an der Schule; das Ergebnis dient als Vorlage für confirm_place oder upsert_event. notes nennt Gründe, wenn die Ortssuche nichts liefert (z. B. Quelle aus).',
		inputSchema: obj({ school: str('ID der Schule (aus list_groups → school.id)'), text: str('Ortsname, wenn keine Schule gemeint ist'), country: str('Land als zweistelliges Kürzel, grenzt die Treffer ein'), event: EVENT, run: RUN, offline: OFFLINE })
	},
	{
		name: 'confirm_place', writes: true,
		description: 'Schreibt die Zuordnung einer Schule fest: Koordinaten, Startbahnhof und Flughäfen. Berechnet dabei das Budget der Gruppen dieser Schule neu. Werte aus resolve_place übernehmen und vorher vom Menschen bestätigen lassen.',
		inputSchema: obj({
			school: str('ID der Schule'), run: RUN, lat: { type: 'number' }, lon: { type: 'number' },
			station: { type: ['object', 'null'], description: 'Startbahnhof {name, id, lat, lon} aus resolve_place, oder null für „ab Ortsmitte“', properties: { name: { type: 'string' }, id: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' } } },
			airports: { type: 'array', items: { type: 'string' }, description: 'IATA-Kürzel; ohne Angabe bis zu fünf Flughäfen im Umkreis' }
		}, ['school', 'lat', 'lon'])
	},
	{ name: 'compute_budget', writes: true, description: 'Berechnet das Erasmus-Budget (Luftlinie, Entfernungsband, Pauschale × Personen, Green Travel und Non-Green Travel) für eine Gruppe (group) oder alle Gruppen einer Projektwoche (event). Meldet eine Warnung, wenn die Luftlinie weniger als 10 km von einer Bandgrenze liegt. Ordnet fehlende Schulorte automatisch zu; die Zuordnung bleibt zur Prüfung offen.', inputSchema: obj({ event: EVENT, group: GROUP, run: RUN }) },
	{
		name: 'search_connections', writes: true,
		description: 'Sucht Verbindungen für eine Gruppe und speichert je Richtung und Verkehrsmittel bis zu drei machbare Verbindungen und zwei gekennzeichnete Verbindungen mit Verstoß, jede mit Preisschätzung und Buchungslink. Ohne dir/mode: beide Richtungen und alle Verkehrsmittel. Bahn und Fernbus kommen aus Transitous; Flug entfällt unter der Erasmus-Luftliniengrenze. Darüber wird er abgeschätzt, wenn die beste machbare Bahn länger braucht als die Schwelle oder die Bahnsuche keine machbare Fahrt liefert. Liegt der Reisetag außerhalb des Fahrplans, wird der gleiche Wochentag an bis zu zwei Vergleichsdaten versucht. Die Option nennt das verwendete Datum (substitute: true). Fällt die Quelle aus, bleibt Bestehendes erhalten und results[].message nennt den Grund. ' + PRICE_RULE,
		inputSchema: obj({ group: GROUP, dir: { type: 'string', enum: ['hin', 'rueck'] }, mode: { type: 'string', enum: ['bahn', 'fernbus', 'flug'] }, run: RUN, offline: OFFLINE }, ['group'])
	},
	{
		name: 'fetch_prices', writes: true,
		description: 'Ruft den Preis einer Option bei einem Werkzeug ab. Standard ist formel (eigene Berechnung). tarifregel prüft Pauschaltickets für die Bahnverbindung. belege_historie berechnet einen Median aus geprüften Belegen. Die Antwort nennt auch, warum ein Werkzeug übersprungen wurde. ' + PRICE_RULE,
		inputSchema: obj({ option: OPTION, source: str('Werkzeugkennung, Standard formel'), provider: str('Alternative zu source'), run: RUN }, ['option'])
	},
	{
		name: 'set_manual_price', writes: true,
		description: 'Trägt einen Preis von Hand an einer Option ein oder überschreibt ihn (Status manuell, Quelle „Handeingabe“, Zeit jetzt). Entweder total (für die ganze Gruppe) oder perPerson angeben; remove: true löscht den Handpreis. Ein Handpreis hat im Vergleich Vorrang vor Schätzung und Anbieterpreis.',
		inputSchema: obj({ option: OPTION, total: { type: 'number', description: 'Betrag gesamt in Euro' }, perPerson: { type: 'number', description: 'Betrag pro Person in Euro' }, note: str('woher der Preis stammt (keine Namen von Personen)'), link: str('Buchungslink (https)'), remove: { type: 'boolean' } }, ['option'])
	},
	{ name: 'compare_event', writes: false, description: 'Liefert die Vergleichsliste einer Projektwoche: eine Zeile je Schule mit Bahn, Fernbus und Flug nebeneinander (Dauer, Umstiege, Preis für Hin- und Rückreise zusammen), Erasmus-Budget, Differenz Budget minus empfohlene Option und Ampel (gruen = Budget deckt Bahn, gelb = deckt nur eine Alternative, rot = deckt nichts, offen = Daten fehlen), dazu die Summen. Eine gewählte gemischte Hin- und Rückreise bestimmt die Empfehlung. Die Antwort kennzeichnet Green Travel und weist auf Expensive Travel hin. Ändert nichts. ' + PRICE_RULE, inputSchema: obj({ event: EVENT }, ['event']) },
	{ name: 'select_option', writes: true, description: 'Markiert eine Option als Vorschlag für ihre Gruppe und Richtung (je Richtung genau eine; die bisherige Auswahl wird aufgehoben). selected: false hebt die Auswahl auf. Der Vorschlag wird im Vergleich und im Reisevorschlag verwendet.', inputSchema: obj({ option: OPTION, selected: { type: 'boolean' } }, ['option']) },
	{ name: 'render_proposal', writes: false, description: 'Erzeugt aus der Textvorlage den Entwurf eines Reisevorschlags für eine Gruppe: Verbindung, Umstiege, Preis mit Stand und Status, Buchungslink, Budget. Nur Text zum Weiterbearbeiten – nichts wird gespeichert oder versendet. Ändert nichts.', inputSchema: obj({ group: GROUP }, ['group']) },
	{ name: 'export_event', writes: false, description: 'Schreibt die Vergleichsliste einer Projektwoche als Excel-Datei auf diesen Rechner und gibt Pfad und Zeilenzahl zurück. Ohne path landet die Datei im aktuellen Ordner. Ändert keine Daten des Toolkits.', inputSchema: obj({ event: EVENT, path: str('Zielpfad der .xlsx-Datei') }, ['event']) },
	{ name: 'receipt_put_file', writes: true, description: 'Liest eine lokale Belegdatei und legt sie im privaten Speicher des Arbeitsbereichs ab.',
		inputSchema: obj({ path: str('Lokaler Pfad zu PDF, Bild, E-Mail, CSV oder XLSX'), art: BELEG_ART }, ['path']) },
	{ name: 'receipt_upload', writes: true, description: 'Gibt einen pfadgebundenen Upload-Token aus oder meldet eine Dublette.',
		inputSchema: obj({ sha256: SHA256, art: BELEG_ART, bytes: { type: 'integer', minimum: 1, maximum: 11534336 } },
			['sha256', 'art', 'bytes']) },
	{ name: 'receipt_file', writes: false, description: 'Gibt einen 300 Sekunden gültigen Token für das private Original aus.',
		inputSchema: obj({ beleg: BELEG }, ['beleg']) },
	{ name: 'receipt_add', writes: true, description: 'Prüft den Upload und legt den Beleg an oder meldet eine Dublette.',
		inputSchema: obj({ sha256: SHA256, art: BELEG_ART,
			...BELEG_DATEN, run: RUN }, ['sha256', 'art']) },
	{ name: 'receipt_update', writes: true, description: 'Ändert die Metadaten eines Belegs.',
		inputSchema: obj({ beleg: BELEG, ...BELEG_DATEN, anmerkung: str('Anmerkung ohne Personennamen'), lesefehler: nullable('string'), abzug: nullable('number'), status: enumOf('neu', 'pruefen', 'fertig', 'verworfen'), run: RUN }, ['beleg']) },
	{ name: 'receipt_resolve', writes: true, description: 'Übernimmt die Preise eines Belegs und setzt ihn auf erledigt.',
		inputSchema: obj({ beleg: BELEG, anmerkung: str('Anmerkung ohne Personennamen'), ohnePreise: { type: 'boolean' } }, ['beleg']) },
	{ name: 'receipt_file_delete', writes: true, description: 'Löscht die Originaldatei und erhält den Beleg samt Preisen.',
		inputSchema: obj({ beleg: BELEG }, ['beleg']) },
	{ name: 'receipt_delete', writes: true, description: 'Löscht den Beleg, seine Originaldatei und Belegpreise.',
		inputSchema: obj({ beleg: BELEG, run: RUN }, ['beleg']) },
	{ name: 'fare_put', writes: true, description: 'Erfasst oder ändert die Preisfelder eines Belegs. Keine Personennamen übergeben. '
		+ 'Beim Ändern genügen die ID des Belegpreises und die geänderten Felder. Die Buchungsnummer wird nur als Hash gespeichert.',
		inputSchema: obj({
			fare: obj({
				id: FARE, beleg: BELEG, seite: nullable('integer'), school: nullable('string'), event: nullable('string'),
				ziel: { ...obj({ name: str('Zielort'), lat: { type: 'number' }, lon: { type: 'number' } }, ['name', 'lat', 'lon']),
					type: ['object', 'null'] },
				dir: enumOf('hin', 'rueck', 'beide'), mode: enumOf('bahn', 'fernbus', 'flug', 'reisebus', 'pkw', 'sonstig'),
				von: str('Abfahrtsort'), nach: str('Ankunftsort'), betrag: { type: 'number' },
				waehrung: { type: 'string', pattern: '^[A-Z]{3}$' }, kurs: nullable('number'),
				jugendliche: { type: 'integer' }, erwachsene: { type: 'integer' }, tarif: str('Tarifname'),
				gruppentarif: nullable('boolean'), buchungsdatum: nullable('string'), reisedatum: str('JJJJ-MM-TT'),
				herkunft: enumOf('hand', 'tabelle', 'ki'),
				felder: { type: 'object', additionalProperties: obj({
					fundstelle: str('Seite oder Tabellenzelle'), konfidenz: { type: 'number', minimum: 0, maximum: 1 }
				}, ['fundstelle', 'konfidenz']) },
				route: str('Reiseweg ohne Personennamen'), besonderheit: { enum: [null, 'lehrerwechsel', 'mehrere_startorte', 'sonstiges'] },
				besonderheitText: str('Beschreibung des Sonderfalls ohne Personennamen'), zaehlt: { type: 'boolean' },
				geprueft: { type: 'boolean' }, notiz: str('Kurze Notiz ohne Personennamen')
			}),
			zuordnung: obj({ schule: str('Schulkennung oder Schulname'), ort: str('Ort der Gruppe'),
				land: str('Zweistelliger Ländercode'), projekt: str('Projektnummer oder Zielort'),
				anreisetag: str('JJJJ-MM-TT') }),
			personenOffen: { type: 'boolean', description: 'Personenzahlen aus dem Beleg, der Gruppe oder dem Teilnahmebeitrag ermitteln' },
			personenGesamt: { type: 'integer', minimum: 1, maximum: 80, description: 'Gesamtzahl der Reisenden laut Beleg, wenn die Aufteilung fehlt' },
			abzug: { type: 'number', description: 'Teilnahmebeiträge. Ändert den Reisepreis nicht.' },
			bookingNumber: nullable('string'), allowDuplicate: { type: 'boolean' }, run: RUN
		}, ['fare']) },
	{ name: 'fare_delete', writes: true, description: 'Löscht einen Belegpreis.',
		inputSchema: obj({ fare: FARE, run: RUN }, ['fare']) },
	{ name: 'receipt_import', writes: true, description: 'Importiert die gespeicherte Tabelle oder alternativ übergebenen CSV-Text oder Excel als Base64.',
		inputSchema: obj({ beleg: BELEG, csv: str('CSV-Text'), xlsx: str('Excel-Tabelle als Base64'), run: RUN }, ['beleg']) },
	{ name: 'receipt_template', writes: false, description: 'Liefert die CSV-Vorlage für den Belegpreis-Import.', inputSchema: obj({}) },
	{ name: 'receipts', writes: false, description: 'Listet Belege, Belegpreise und die Prüfliste.', inputSchema: obj({}) },
	{ name: 'fares_accept', writes: true, description: 'Übernimmt vollständige ungeprüfte Belegpreise ohne Hinweise.',
		inputSchema: obj({ fares: { type: 'array', items: FARE } }) },
	{ name: 'receipt_corrections', writes: false, description: 'Listet die jüngsten Korrekturen an gelesenen Belegen und ihre Häufigkeit je Feld und Art.',
		inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 } }) },
	{ name: 'receipt_stats', writes: false, description: 'Liefert die Belegpreisauswertung und den Stand.',
		inputSchema: obj({ vorlaeufig: { type: 'boolean', description: 'Auch ungeprüfte vollständige Preise auswerten' } }) },
	{ name: 'analysis', writes: false, description: 'Liefert die Analyse: je Projektwoche die Summe der empfohlenen Reisen gegen das passende Erasmus-Budget (mit Preisstatus und Stand) und die Reisepauschalen aller belegten Programmjahre mit Quelle. Ändert nichts.', inputSchema: obj({}) },
	{ name: 'provider_status', writes: false, description: 'Listet Werkzeuge, ihren Status, Schalter, Verbrauch und Beispiele.',
		inputSchema: obj({ event: EVENT }) },
	{ name: 'set_provider', writes: true, description: 'Setzt den Schalter des Arbeitsbereichs oder der Projektwoche. null löscht den Schalter.',
		inputSchema: obj({ provider: str('Werkzeugkennung'), enabled: { type: ['boolean', 'null'] }, event: EVENT }, ['provider', 'enabled']) },
	{ name: 'provider_run', writes: true, description: 'Führt ein Werkzeug mit der Eingabe oder seinem Beispiel aus.',
		inputSchema: obj({ provider: str('Werkzeugkennung'), input: { type: 'object', properties: {
			von: { type: 'object' }, nach: { type: 'object' }, datum: str('JJJJ-MM-TT'), zeit: str('HH:MM'),
			richtung: { enum: ['hin', 'rueck'] }, verkehrsmittel: { enum: ['bahn', 'fernbus', 'flug'] },
			personen: { type: 'object' }, waehrung: { type: 'string', pattern: '^[A-Z]{3}$' }, zeitzone: str('IANA-Zeitzone am Ziel'),
			verbindung: { type: 'object', description: 'Für tarifregel: ab, an (ISO-Zeit) und abschnitte mit produkt, vonHalt, nachHalt und zeitzone' }
		}, required: ['von', 'nach', 'datum'], additionalProperties: false }, event: EVENT, fresh: FRESH, run: RUN }, ['provider']) },
	{ name: 'run_log', writes: false, description: 'Liest Ereignisse des Laufs, optional erst nach der angegebenen ID.',
		inputSchema: obj({ run: RUN, after: { type: 'integer', minimum: 0 } }, ['run']) },
	{ name: 'log_detail', writes: false, description: 'Liest Eingabe und Ausgabe eines Protokolleintrags.',
		inputSchema: obj({ id: { type: 'integer', minimum: 1 } }, ['id']) },
	{ name: 'runs', writes: false, description: 'Listet die jüngsten Läufe der Projektwoche.',
		inputSchema: obj({ event: EVENT, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['event']) },
	{
		name: 'run_event', writes: true,
		description: 'Berechnet Budget, Verbindungen, Schätzpreise, anwendbare Nahverkehrstarife und Belegpreise für die Projektwoche. Fortsetzungen verwenden dieselbe UUID und after. ' + PRICE_RULE,
		inputSchema: obj({ event: EVENT, group: GROUP, run: RUN, after: str('Fortsetzen hinter dieser Gruppe'),
			only: { enum: [
				'transitous', 'formel', 'tarifregel', 'belege_historie', 'duffel', 'serpapi_flights', 'aerodatabox',
				'pkw_modell', 'reisebus_modell', 'ors_strasse', 'regiojet'
			] },
			fresh: FRESH, offline: OFFLINE }, ['event'])
	}
];

const HANDLERS = {
	receipt_put_file: ({ path: file, art }) => putReceiptFile(file, art),
	async import_groups({ event, path: file, csv, run }) {
		if (file) {
			const buf = fs.readFileSync(file);
			return call('import_groups', /\.xlsx$/i.test(file) ? { event, run, xlsx: buf.toString('base64') } : { event, run, csv: buf.toString('utf8') });
		}
		return call('import_groups', { event, csv, run });
	},
	async export_event({ event, path: file }) {
		const r = await call('export_event', { event }), out = path.resolve(file || r.filename);
		fs.writeFileSync(out, Buffer.from(r.xlsx, 'base64'));
		return { path: out, rows: r.rows };
	},
	async run_event({ event, after, offline, group, only, fresh, run = crypto.randomUUID() }, progress) {
		const groups = [];
		let total = 0;
		for (let round = 0; round < 200; round++) {
			let r;
			try { r = await call('run_event', { event, after, offline, group, only, fresh, run }); }
			catch (e) { return { run, event, done: false, after: after ?? null, total, groups, error: e.message, hint: 'Mit run und after erneut aufrufen, um fortzusetzen.' }; }
			total = r.total;
			for (const g of r.progress) { groups.push(g); await progress(groups.length, total, `${g.school}: ${g.ok ? 'fertig' : 'mit Hinweisen'}`); }
			if (r.done) return { run, event, done: true, total, groups };
			after = r.after;
		}
		return { run, event, done: false, after, total, groups };
	}
};

const server = new Server({ name: 'reiserouten-toolkit', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: !t.writes, destructiveHint: false, openWorldHint: ['resolve_place', 'search_connections', 'run_event'].includes(t.name) } }))
}));
server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
	const { name, arguments: args = {} } = req.params, tool = TOOLS.find((t) => t.name === name);
	const progressToken = req.params._meta?.progressToken;
	const progress = async (n, total, message) => { if (progressToken !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: n, total, message } }).catch((e) => console.error('Fortschritt nicht gemeldet:', e.message)); };
	try {
		if (!tool) throw new Error(`Unbekanntes Werkzeug „${name}“.`);
		const data = HANDLERS[name] ? await HANDLERS[name](args, progress) : await call(name, args);
		return { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] };
	} catch (e) {
		return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.message }) }] };
	}
});
await server.connect(new StdioServerTransport());
