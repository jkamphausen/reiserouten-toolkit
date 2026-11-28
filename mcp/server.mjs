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

try { process.loadEnvFile(path.join(import.meta.dirname, '.env')); } catch { /* Werte können auch aus der Umgebung kommen */ }
const { REISE_SUPABASE_URL: BASE, REISE_ANON_KEY: ANON, REISE_USER: USER, REISE_PASSWORD: PASS } = process.env;
let workspace = process.env.REISE_WORKSPACE || null;

// ---------- Anmeldung und Aufruf ----------
let session = null;
async function token() {
	if (session && session.expires > Date.now() + 60000) return session.token;
	if (!BASE || !ANON || !USER || !PASS) throw new Error('Zugang fehlt: REISE_SUPABASE_URL, REISE_ANON_KEY, REISE_USER und REISE_PASSWORD in mcp/.env eintragen.');
	const r = await fetch(`${BASE}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: USER, password: PASS }) });
	const j = await r.json().catch(() => null);
	if (!r.ok || !j?.access_token) throw new Error('Anmeldung fehlgeschlagen. Nutzer und Passwort in mcp/.env prüfen.');
	session = { token: j.access_token, expires: Date.now() + j.expires_in * 1000 };
	return session.token;
}
async function post(fn, body) {
	const r = await fetch(`${BASE}/functions/v1/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}`, apikey: ANON }, body: JSON.stringify(body) });
	const j = await r.json().catch(() => null);
	if (!r.ok || !j?.ok) throw new Error(j?.error?.message ?? `Server antwortet mit ${r.status}.`);
	return j.data;
}
async function call(action, params = {}) {
	if (!workspace) {
		const s = await post('api', { action: 'session' });
		workspace = s.workspaces?.[0]?.id;
		if (!workspace) throw new Error('Der Nutzer gehört zu keinem Arbeitsbereich.');
	}
	return post('reise', { action, ws: workspace, ...params });
}

// ---------- Werkzeuge ----------
const str = (description) => ({ type: 'string', description });
const EVENT = str('ID der Projektwoche (aus list_events), z. B. ev-schulbruecke-luebeck-2027');
const GROUP = str('ID der Gruppe (aus list_groups oder compare_event)');
const OPTION = str('ID der Reiseoption (aus search_connections oder compare_event → parts[].option)');
const OFFLINE = { type: 'boolean', description: 'true = nichts im Netz anfragen, nur den Zwischenspeicher verwenden' };
const PRICE_RULE = 'Jeder Preis in der Antwort trägt source (Quelle), at (Abfragezeit) und status (schaetzung, abgefragt, hochgerechnet, ki, manuell, nicht_veroeffentlicht, nicht_verfuegbar).';
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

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
			flightFromHours: { type: 'number', description: 'Flüge erst prüfen, wenn die Bahn so viele Stunden braucht (Standard 12)' }, programYear: { type: 'integer', description: 'Erasmus-Programmjahr (Standard: Jahr der Anreise)' }
		})
	},
	{
		name: 'import_groups', writes: true,
		description: 'Liest Schulen und Gruppen einer Projektwoche aus einer CSV- oder Excel-Datei (path) oder aus CSV-Text (csv). Feste Spalten: schule; ort; land (zweistellig); schueler; begleitungen; altersgruppen; zusatztag (0/1); optional lat; lon. Keine Namen von Personen. Fehlerhafte Zeilen brechen den Import nicht ab: Die Antwort nennt imported, created, updated und errors[{line, message}]. Erneuter Import derselben Schule aktualisiert die Gruppe. Das Budget entsteht sofort; fehlende Orte werden automatisch zugeordnet und bleiben zur Prüfung offen. budgets meldet berechnete und offene Budgets.',
		inputSchema: obj({ event: EVENT, path: str('Pfad zu einer .csv- oder .xlsx-Datei auf diesem Rechner'), csv: str('CSV-Text statt einer Datei') }, ['event'])
	},
	{ name: 'list_groups', writes: false, description: 'Listet die Gruppen einer Projektwoche mit Schule, Personenzahl, Budget, Anzahl gespeicherter Optionen je Richtung und Verkehrsmittel, Hinweisen (notes) und den noch offenen Schritten (open). Benutzen, um zu sehen, was für welche Schule noch fehlt. Ändert nichts.', inputSchema: obj({ event: EVENT }, ['event']) },
	{
		name: 'resolve_place', writes: false,
		description: 'Löst einen Ort auf: Vorschläge für Koordinaten, Bahnhöfe (mit id) und die nächsten Flughäfen. Entweder school (ID der Schule) oder text (+ country) angeben. Speichert nichts an der Schule; das Ergebnis dient als Vorlage für confirm_place oder upsert_event. notes nennt Gründe, wenn die Ortssuche nichts liefert (z. B. Quelle aus).',
		inputSchema: obj({ school: str('ID der Schule (aus list_groups → school.id)'), text: str('Ortsname, wenn keine Schule gemeint ist'), country: str('Land als zweistelliges Kürzel, grenzt die Treffer ein'), offline: OFFLINE })
	},
	{
		name: 'confirm_place', writes: true,
		description: 'Schreibt die Zuordnung einer Schule fest: Koordinaten, Startbahnhof und Flughäfen. Berechnet dabei das Budget der Gruppen dieser Schule neu. Werte aus resolve_place übernehmen und vorher vom Menschen bestätigen lassen.',
		inputSchema: obj({
			school: str('ID der Schule'), lat: { type: 'number' }, lon: { type: 'number' },
			station: { type: ['object', 'null'], description: 'Startbahnhof {name, id, lat, lon} aus resolve_place, oder null für „ab Ortsmitte“', properties: { name: { type: 'string' }, id: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' } } },
			airports: { type: 'array', items: { type: 'string' }, description: 'IATA-Kürzel; ohne Angabe die drei nächsten' }
		}, ['school', 'lat', 'lon'])
	},
	{ name: 'compute_budget', writes: true, description: 'Berechnet das Erasmus-Budget (Luftlinie, Entfernungsband, Pauschale × Personen, Green Travel und Non-Green Travel) für eine Gruppe (group) oder alle Gruppen einer Projektwoche (event). Meldet eine Warnung, wenn die Luftlinie weniger als 10 km von einer Bandgrenze liegt. Ordnet fehlende Schulorte automatisch zu; die Zuordnung bleibt zur Prüfung offen.', inputSchema: obj({ event: EVENT, group: GROUP }) },
	{
		name: 'search_connections', writes: true,
		description: 'Sucht Verbindungen für eine Gruppe und speichert je Richtung und Verkehrsmittel bis zu drei machbare Verbindungen und zwei gekennzeichnete Verbindungen mit Verstoß, jede mit Preisschätzung und Buchungslink. Ohne dir/mode: beide Richtungen und alle Verkehrsmittel. Bahn und Fernbus kommen aus Transitous; Flug ist in Stufe 1 eine Abschätzung und wird nur geprüft, wenn die beste machbare Bahn länger braucht als die Schwelle oder die Bahnsuche keine machbare Fahrt liefert. Liegt der Reisetag außerhalb des Fahrplans, wird der gleiche Wochentag an bis zu zwei Vergleichsdaten versucht. Die Option nennt das verwendete Datum (substitute: true). Fällt die Quelle aus, bleibt Bestehendes erhalten und results[].message nennt den Grund. ' + PRICE_RULE,
		inputSchema: obj({ group: GROUP, dir: { type: 'string', enum: ['hin', 'rueck'] }, mode: { type: 'string', enum: ['bahn', 'fernbus', 'flug'] }, offline: OFFLINE }, ['group'])
	},
	{
		name: 'fetch_prices', writes: true,
		description: 'Ruft den Preis einer Option bei einer Quelle ab (Standard: schaetzung = eigene Berechnung). In Stufe 1 liefert nur die Schätzung Beträge; andere Quellen (regiojet, sncf_open_data, serpapi_flights, flix_web, db_vendo, mav, oebb, links) ergeben einen Eintrag ohne Betrag mit Status nicht_verfuegbar oder nicht_veroeffentlicht und lesbarem Grund. Quellen und ihren Stand zeigt provider_status. ' + PRICE_RULE,
		inputSchema: obj({ option: OPTION, source: str('Kennung der Quelle, Standard schaetzung') }, ['option'])
	},
	{
		name: 'set_manual_price', writes: true,
		description: 'Trägt einen Preis von Hand an einer Option ein oder überschreibt ihn (Status manuell, Quelle „Handeingabe“, Zeit jetzt). Entweder total (für die ganze Gruppe) oder perPerson angeben; remove: true löscht den Handpreis. Ein Handpreis hat im Vergleich Vorrang vor Schätzung und Anbieterpreis.',
		inputSchema: obj({ option: OPTION, total: { type: 'number', description: 'Betrag gesamt in Euro' }, perPerson: { type: 'number', description: 'Betrag pro Person in Euro' }, note: str('woher der Preis stammt (keine Namen von Personen)'), link: str('Buchungslink (https)'), remove: { type: 'boolean' } }, ['option'])
	},
	{ name: 'compare_event', writes: false, description: 'Liefert die Vergleichsliste einer Projektwoche: eine Zeile je Schule mit Bahn, Fernbus und Flug nebeneinander (Dauer, Umstiege, Preis für Hin- und Rückreise zusammen), Erasmus-Budget, Differenz Budget minus empfohlene Option und Ampel (gruen = Budget deckt Bahn, gelb = deckt nur eine Alternative, rot = deckt nichts, offen = Daten fehlen), dazu die Summen. Ändert nichts. ' + PRICE_RULE, inputSchema: obj({ event: EVENT }, ['event']) },
	{ name: 'select_option', writes: true, description: 'Markiert eine Option als Vorschlag für ihre Gruppe und Richtung (je Richtung genau eine; die bisherige Auswahl wird aufgehoben). selected: false hebt die Auswahl auf. Der Vorschlag wird im Vergleich und im Reisevorschlag verwendet.', inputSchema: obj({ option: OPTION, selected: { type: 'boolean' } }, ['option']) },
	{ name: 'render_proposal', writes: false, description: 'Erzeugt aus der Textvorlage den Entwurf eines Reisevorschlags für eine Gruppe: Verbindung, Umstiege, Preis mit Stand und Status, Buchungslink, Budget. Nur Text zum Weiterbearbeiten – nichts wird gespeichert oder versendet. Ändert nichts.', inputSchema: obj({ group: GROUP }, ['group']) },
	{ name: 'export_event', writes: false, description: 'Schreibt die Vergleichsliste einer Projektwoche als Excel-Datei auf diesen Rechner und gibt Pfad und Zeilenzahl zurück. Ohne path landet die Datei im aktuellen Ordner. Ändert keine Daten des Toolkits.', inputSchema: obj({ event: EVENT, path: str('Zielpfad der .xlsx-Datei') }, ['event']) },
	{ name: 'provider_status', writes: false, description: 'Zeigt alle Quellen: an oder aus (mit Grund), Abfragelimit und Verbrauch heute, letzter Fehler, ob eine Quelle blockiert hat, dazu die Einstellungen (Gültigkeit des Zwischenspeichers, Flugschwelle). Benutzen, wenn Verbindungen oder Preise fehlen. Ändert nichts.', inputSchema: obj({}) },
	{
		name: 'run_event', writes: true,
		description: 'Sammelauftrag für eine Projektwoche: Budget, Verbindungen (Bahn, Fernbus, Flug-Abschätzung, beide Richtungen) und Preisschätzung für alle Gruppen. Meldet den Fortschritt je Gruppe, bricht bei Ausfall einer Quelle nicht ab (Grund steht im jeweiligen Schritt) und lässt sich fortsetzen: Bei Abbruch nennt die Antwort after; mit diesem Wert erneut aufrufen. Wiederholte Läufe nutzen den Zwischenspeicher. ' + PRICE_RULE,
		inputSchema: obj({ event: EVENT, after: str('Fortsetzen hinter dieser Gruppe (Wert aus einer früheren Antwort)'), offline: OFFLINE }, ['event'])
	}
];

const HANDLERS = {
	async import_groups({ event, path: file, csv }) {
		if (file) {
			const buf = fs.readFileSync(file);
			return call('import_groups', /\.xlsx$/i.test(file) ? { event, xlsx: buf.toString('base64') } : { event, csv: buf.toString('utf8') });
		}
		return call('import_groups', { event, csv });
	},
	async export_event({ event, path: file }) {
		const r = await call('export_event', { event }), out = path.resolve(file || r.filename);
		fs.writeFileSync(out, Buffer.from(r.xlsx, 'base64'));
		return { path: out, rows: r.rows };
	},
	async run_event({ event, after, offline }, progress) {
		const groups = [];
		let total = 0;
		for (let round = 0; round < 200; round++) {
			let r;
			try { r = await call('run_event', { event, ...(after != null ? { after } : {}), ...(offline ? { offline } : {}) }); }
			catch (e) { return { event, done: false, after: after ?? null, total, groups, error: e.message, hint: 'Mit dem Wert after erneut aufrufen, um fortzusetzen.' }; }
			total = r.total;
			for (const g of r.progress) { groups.push(g); await progress(groups.length, total, `${g.school}: ${g.ok ? 'fertig' : 'mit Hinweisen'}`); }
			if (r.done) return { event, done: true, total, groups };
			after = r.after;
		}
		return { event, done: false, after, total, groups };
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
