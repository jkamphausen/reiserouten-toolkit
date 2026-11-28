/**
 * Tests ohne Netz und ohne Datenbank:  node --test tests/
 * Anbieterabfragen laufen nur gegen tests/aufzeichnungen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bandFor, budget, estimate, haversine, travelDates, zonedToUtc, STATUS } from '../supabase/functions/_shared/reise/rechnen.ts';
import { parseCsv, readImport, readXlsx, writeXlsx, fromBase64 } from '../supabase/functions/_shared/reise/tabelle.ts';
import { bestPrice, priceError, validate } from '../supabase/functions/_shared/reise/modell.ts';
import { ask, SourceError } from '../supabase/functions/_shared/reise/quellen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const run = (env, tool, p = {}) => TOOLS[tool].run(env, p);
const CSV = fs.readFileSync(path.join(import.meta.dirname, '..', 'beispiel', 'schulen.csv'), 'utf8');
const PRIWALL = { lat: 53.9575, lon: 10.8855 };
const WHERE = { krakow: [50.0647, 19.945], budapest: [47.4979, 19.0402], lyon: [45.764, 4.8357], praha: [50.0755, 14.4378] };

test('Haversine', () => {
	assert.ok(Math.abs(haversine({ lat: 52.52, lon: 13.405 }, { lat: 48.1372, lon: 11.5756 }) - 504.4) < 1, 'Berlin–München');
	assert.equal(haversine(PRIWALL, PRIWALL), 0);
	assert.ok(Math.abs(haversine({ lat: 0, lon: 0 }, { lat: 0, lon: 180 }) - Math.PI * 6371.0088) < 0.01, 'halber Äquator');
	assert.equal(haversine({ lat: 10, lon: 20 }, { lat: -30, lon: 50 }), haversine({ lat: -30, lon: 50 }, { lat: 10, lon: 20 }));
});

test('Bandzuordnung samt Grenzfällen', () => {
	const b = (km) => bandFor(km, 2027).band?.ab_km ?? null;
	assert.deepEqual([9.9, 10, 99, 99.9, 100, 499.9, 500, 1999.9, 2000, 2999, 3000, 3999.9, 4000, 7999, 8000, 20000].map(b), [null, 10, 10, 10, 100, 100, 500, 500, 2000, 2000, 3000, 3000, 4000, 4000, 8000, 8000]);
	assert.match(bandFor(5, 2027).warning, /keine Reisepauschale/);
	assert.match(bandFor(492, 2027).warning, /Bandgrenze 500 km/);
	assert.match(bandFor(509.9, 2027).warning, /Bandgrenze 500 km/);
	assert.equal(bandFor(510, 2027).warning, null);
	assert.equal(bandFor(490, 2027).warning, null);
	assert.throws(() => bandFor(100, 2031), /Programmjahr 2031/);
});

test('Budget: Personen × Pauschale, Begleitungen zählen mit', () => {
	const b = budget(880.44, 7, 2027, '2026-11-27T10:00:00Z');
	assert.deepEqual([b.green, b.nonGreen, b.perPerson.green, b.perPerson.nonGreen, b.km], [7 * 417, 7 * 309, 417, 309, 880.4]);
	assert.match(b.source, /Programme Guide 2027/);
	assert.deepEqual([budget(50, 10, 2027, '').green, budget(50, 10, 2027, '').nonGreen], [560, 280]);
	assert.deepEqual([budget(4500, 3, 2027, '').green, budget(4500, 3, 2027, '').nonGreen], [3564, 3564]);
	assert.equal(budget(3, 9, 2027, '').green, 0);
});

test('Preisschätzung nach festen Regeln', () => {
	// Bahn, 1000 km Luftlinie → 1300 km Strecke: 300×0,16 + 500×0,12 + 500×0,09 = 153
	assert.deepEqual(estimate('bahn', 1000, 'DE', 7), { perPerson: 153, total: 1071 });
	assert.equal(estimate('bahn', 1000, 'PL', 1).perPerson, Math.round(153 * 0.7));
	assert.equal(estimate('bahn', 1000, 'XX', 1).perPerson, 153, 'unbekanntes Land → Faktor 1');
	assert.equal(estimate('bahn', 20, 'DE', 1).perPerson, 15, 'Mindestpreis');
	assert.equal(estimate('fernbus', 1000, 'DE', 1).perPerson, 81);
	assert.equal(estimate('flug', 1000, 'PL', 2).total, 320, 'Flug ohne Länderfaktor: 90 + 70');
	assert.deepEqual(estimate('bahn', 1000, 'DE', 7), estimate('bahn', 1000, 'DE', 7));
});

test('Zeit und Vergleichsdaten', () => {
	assert.equal(zonedToUtc('2027-09-19', '18:00', 'Europe/Berlin').toISOString(), '2027-09-19T16:00:00.000Z');
	assert.equal(zonedToUtc('2026-12-06', '18:00', 'Europe/Berlin').toISOString(), '2026-12-06T17:00:00.000Z');
	assert.deepEqual(travelDates('2026-12-06', '2026-11-27'), [{ date: '2026-12-06', substitute: false }, { date: '2026-11-29', substitute: true }]);
	assert.deepEqual(travelDates('2027-09-19', '2026-11-27').map(x => x.date), ['2027-09-19', '2026-12-06', '2026-11-29']);
	assert.equal(travelDates('2027-09-19', '2026-11-30', '2026-12-06')[1].date, '2026-12-06', 'früheres Vergleichsdatum bleibt');
	assert.equal(travelDates('2027-09-19', '2026-12-08', '2026-12-06')[1].date, '2026-12-20', 'vergangenes Vergleichsdatum wird ersetzt');
});

test('Import: fehlerhafte Zeilen einzeln, Rest wird übernommen; Excel wie CSV', async () => {
	const bad = CSV + 'Ohne Land;Wien;Österreich;5;1;;;;\nZu viele;Wien;AT;abc;1;;;;\nLiceum Wisła (erfunden);Kraków;PL;6;1;;;;\n';
	const r = readImport(parseCsv(bad));
	assert.equal(r.rows.length, 7);
	assert.deepEqual(r.errors.map((e) => e.line), [9, 10, 11]);
	assert.match(r.errors[0].message, /zweistelliges Kürzel/);
	assert.match(r.errors[2].message, /doppelt/);
	assert.ok(new Set(r.rows.map((x) => x.land)).size >= 4, 'Beispieldatei: mindestens vier Länder');
	assert.match(readImport([['schule', 'ort']]).errors[0].message, /Spalte fehlt/);
	assert.deepEqual(parseCsv('a,b\n"x, ""y""",2\n'), [['a', 'b'], ['x, "y"', '2']]);
	const x = await readXlsx(writeXlsx('S', parseCsv(CSV).map((row, i) => row.map((c, j) => (i && (j === 3 || j === 4) ? +c : c)))));
	assert.deepEqual(readImport(x).rows, readImport(parseCsv(CSV)).rows);
});

test('Kein Preis ohne Quelle, Abfragezeit und Status', () => {
	const ok = { total: 100, perPerson: 10, currency: 'EUR', source: 'X', at: '2026-11-27T10:00:00Z', status: 'manuell' };
	assert.equal(priceError(ok), null);
	for (const k of ['source', 'at', 'status']) assert.ok(priceError({ ...ok, [k]: undefined }), k);
	assert.ok(priceError({ ...ok, status: 'geraten' }));
	assert.ok(priceError({ ...ok, status: 'nicht_verfuegbar' }), 'Status ohne Betrag darf keinen tragen');
	assert.equal(priceError({ ...ok, total: null, perPerson: null, status: 'nicht_veroeffentlicht' }), null);
	assert.equal(STATUS.length, 7);
	assert.match(validate('option', { id: 'op-1', group: 'g', dir: 'hin', mode: 'bahn', minutes: 1, transfers: 0, legs: [], requestedDate: '2027-09-19', date: '2027-09-19', substitute: false, selected: false, source: { name: 'T', at: ok.at }, prices: [ok], links: [], hints: [] }), /Preisschätzung/);
});

test('Zwischenspeicher: gilt bis zum Ablauf, danach neu; ohne Netz der alte Stand', async () => {
	const { env, calls, advance, store } = makeEnv();
	const url = 'https://api.transitous.org/api/v6/plan?fromPlace=50.06,19.94&transitModes=RAIL', DAY = 86400000, red = (x) => x.itineraries.length;
	const a = await ask(env, 'transitous', 't', url, 7 * DAY, red);
	assert.deepEqual([a.cached, a.stale, calls.length], [false, false, 1]);
	assert.match(calls[0].ua, /^reiserouten-toolkit\/[\d.]+ \(test@example\.org\)$/);
	advance(6 * DAY);
	const b = await ask(env, 'transitous', 't', url, 7 * DAY, red);
	assert.deepEqual([b.cached, b.data, b.at, calls.length], [true, a.data, a.at, 1]);
	advance(2 * DAY);
	assert.equal((await ask(env, 'transitous', 't', url, 7 * DAY, red)).cached, false, 'abgelaufen → neu gefragt');
	assert.equal(calls.length, 2);
	advance(8 * DAY);
	const off = await ask({ ...env, offline: true }, 'transitous', 't', url, 7 * DAY, red);
	assert.deepEqual([off.cached, off.stale, calls.length], [true, true, 2]);
	await assert.rejects(ask({ ...env, offline: true }, 'transitous', 't', url + '&x=1', DAY, red), SourceError);
	await assert.rejects(ask({ ...env, contact: null }, 'transitous', 't', url + '&x=2', DAY, red), /Kontaktadresse/);
	assert.equal(store.entries.length, 6, 'jede Abfrage steht im Protokoll');
});

test('Abfragelimit: Abstand und Tageslimit', async () => {
	const { env, slept, store } = makeEnv();
	for (let i = 0; i < 3; i++) await ask(env, 'transitous', 't', `https://api.transitous.org/api/v6/plan?fromPlace=1,${i}&transitModes=RAIL`, 1, (x) => x);
	assert.deepEqual(slept, [1100, 1100], 'höchstens eine Anfrage pro 1,1 s');
	(await store.states()); store.claim = async () => ({ ok: false, waitMs: 0, count: 400 });
	await assert.rejects(ask(env, 'transitous', 't', 'https://api.transitous.org/api/v6/plan?fromPlace=9,9&transitModes=RAIL', 1, (x) => x), /Tageslimit/);
});

test('Sperre: Modul schaltet sich ab und meldet das', async () => {
	const { env, store } = makeEnv();
	let n = 0;
	env.fetch = async () => (n++, new Response('<html>Are you human?</html>', { status: 403, headers: { 'content-type': 'text/html' } }));
	await assert.rejects(ask(env, 'transitous', 't', 'https://api.transitous.org/a', 1, (x) => x), /abgeschaltet/);
	await assert.rejects(ask(env, 'transitous', 't', 'https://api.transitous.org/b', 1, (x) => x), /blockiert/);
	assert.equal(n, 1, 'nach der Sperre keine weitere Anfrage');
	const st = (await run(env, 'provider_status')).providers.find((p) => p.id === 'transitous');
	assert.equal(st.enabled, false);
	assert.match(st.off, /blockiert/);
	await run(env, 'set_provider', { provider: 'transitous', enabled: true });
	assert.equal((await store.states()).transitous.blockedAt, null);
});

async function setup(t) {
	await run(t.env, 'upsert_event', { name: 'SchulBrücke Lübeck 2027', place: 'Travemünde-Priwall', ...PRIWALL, airports: ['HAM'], arrivalDate: '2027-09-19', departureDate: '2027-09-25' });
	const imp = await run(t.env, 'import_groups', { event: 'ev-schulbruecke-luebeck-2027', csv: CSV });
	return imp;
}

test('Ablauf vom Import bis zum Excel-Export, zweiter Lauf ohne Netz, Ausfall einer Quelle', async () => {
	const t = makeEnv(), { env } = t, EV = 'ev-schulbruecke-luebeck-2027';
	const imp = await setup(t);
	assert.deepEqual([imp.imported, imp.errors.length], [7, 0]);
	const groups = await run(env, 'list_groups', { event: EV });
	assert.ok(groups[0].open.includes('Ort und Startbahnhof bestätigen'));

	// ohne auffindbaren Ort: begründeter Status statt Abbruch
	let r = await run(env, 'run_event', { event: EV });
	assert.equal(r.done, true);
	// die Ortssuche läuft selbst los (je Schule Haltestellen und Orte), findet in den Aufzeichnungen aber nichts
	assert.ok(r.progress.every((g) => !g.ok && g.steps[0].step === 'ort' && /nicht gefunden/.test(g.steps[0].message)));
	assert.equal(t.calls.length, 14);

	for (const g of groups) {
		const key = Object.keys(WHERE).find((k) => g.school.id.includes(k));
		if (key) await run(env, 'confirm_place', { school: g.school.id, lat: WHERE[key][0], lon: WHERE[key][1], station: { name: g.school.place + ' Hbf', id: '', lat: WHERE[key][0], lon: WHERE[key][1] } });
	}
	r = await run(env, 'run_event', { event: EV });
	assert.equal(r.done, true);
	const kr = r.progress.find((g) => g.group.includes('krakow'));
	assert.match(kr.steps.find((s) => s.step === 'hin.bahn').message, /keine Fahrplandaten.*06\.12\.2026/);
	assert.match(kr.steps.find((s) => s.step === 'rueck.bahn').message, /0 Verbindung/);

	const cmp = await run(env, 'compare_event', { event: EV });
	assert.equal(cmp.rows.length, 7);
	assert.equal(cmp.sums.persons, 54);
	const row = cmp.rows.find((x) => x.group.includes('budapest'));
	assert.equal(row.budget.green, 9 * 417);
	assert.match(cmp.rows.find((x) => x.group.includes('krakow')).modes.bahn.note, /keine Fahrplandaten/, 'Krakau: begründeter Status statt Bahn');
	assert.equal(row.modes.bahn.parts.length, 0);
	assert.match(row.modes.bahn.note, /keine machbare Verbindung gefunden.*keine Fahrplandaten/);
	assert.deepEqual([row.light, row.lightText, row.cheapest.mode], ['gelb', 'Budget deckt nur Flug', 'flug'], 'Bahn mit Verstößen, Flug abgeschätzt');

	// F7: je Richtung und Verkehrsmittel bis zu drei machbare und bis zu zwei mit Verstoß
	const opts = [...t.store.docs.option.values()];
	for (const g of ['krakow', 'budapest', 'lyon']) for (const m of ['bahn', 'fernbus']) {
		const mine = opts.filter((o) => o.group.includes(g) && o.mode === m && o.dir === 'hin').sort((a, b) => a.rank - b.rank);
		assert.ok(mine.length >= (g === 'krakow' && m === 'bahn' ? 0 : 1) && mine.length <= 5, `${g} ${m}: ${mine.length}`);
		assert.ok(mine.filter((o) => !o.violations.length).length <= 3);
		assert.ok(mine.filter((o) => o.violations.length).length <= 2);
		assert.ok(mine.every((o) => o.violations.length || Date.parse(o.arr) <= Date.parse('2026-12-06T17:00:00Z')),
			'machbare Optionen kommen vor der spätesten Ankunft an');
		assert.ok(mine.every((o) => g === 'budapest' || o.arr >= '2026-12-05T23:00:00Z'), 'Ankunft am Anreisetag (Budapest hat Zusatztag: auch am Vortag)');
		if (m === 'fernbus') assert.ok(mine.every((o) => o.legs.some((l) => l.kind === 'fernbus')));
		else assert.ok(mine.every((o) => !o.legs.some((l) => l.kind === 'fernbus')));
	}
	// kein Betrag ohne Quelle, Zeit und Status – und jede Option hat eine Schätzung
	for (const o of opts) { assert.equal(validate('option', o), null); assert.ok(o.prices.every((p) => priceError(p) === null)); }
	// F15
	const bahn = opts.find((o) => o.group.includes('budapest') && o.mode === 'bahn' && o.rank === 51);
	assert.match(bahn.hints[0].text, /DB-Gruppentarif möglich/);
	assert.match(bahn.links[0].url, /^https:\/\/www\.bahn\.de\/buchung\/fahrplan\/suche#sts=true&so=Budapest%20Hbf&zo=Travem%C3%BCnde-Priwall&soid=A%3D2%40O%3DBudapest%20Hbf%40X%3D19040200%40Y%3D47497900%40&zoid=.*&r=13:16:KLASSENLOS:2,9:16:KLASSENLOS:7&hd=2027-09-19T\d\d:\d\d:00&/);
	assert.match(opts.find((o) => o.mode === 'fernbus').links[0].url, /^https:\/\/shop\.flixbus\.de\/search\?rideDate=19\.09\.2027&adult=\d+/);
	// Flug nur, wenn die Bahn länger als 12 h braucht
	const flug = opts.filter((o) => o.mode === 'flug' && o.dir === 'hin');
	assert.ok(flug.length >= 1 && flug.every((o) => o.estimated && /google\.com\/travel\/flights/.test(o.links[0].url)));

	// Handpreis, Auswahl, Quelle ohne Modul, Vorschlag
	const man = await run(env, 'set_manual_price', { option: bahn.id, perPerson: 89.5, note: 'Angebot am Schalter' });
	assert.deepEqual([man.effective.status, man.effective.total, man.effective.source], ['manuell', 805.5, 'Handeingabe']);
	await assert.rejects(run(env, 'set_manual_price', { option: bahn.id }), /Entweder/);
	await run(env, 'select_option', { option: bahn.id });
	const fp = await run(env, 'fetch_prices', { option: bahn.id, source: 'db_vendo' });
	assert.deepEqual([fp.price.status, fp.price.total], ['nicht_verfuegbar', null]);
	assert.equal(fp.effective.status, 'manuell');
	const text = (await run(env, 'render_proposal', { group: bahn.group })).text;
	assert.match(text, /^ENTWURF/);
	assert.match(text, /805,5 € gesamt \(89,5 € pro Person\), von Hand · Quelle: Handeingabe · Stand 27\.11\.2026/);
	assert.match(text, /bahn\.de: https:\/\/www\.bahn\.de/);
	assert.match(text, /Vergleichsdatum So 06\.12\.2026/);

	const x = await run(env, 'export_event', { event: EV });
	const table = await readXlsx(fromBase64(x.xlsx));
	assert.equal(table[0][0], 'Schule');
	assert.equal(table.filter((r) => /erfunden/.test(r[0])).length, 7);

	// zweiter Lauf ohne Netz: gleiche Vergleichsliste, keine Anfrage, nichts neu geschrieben
	const before = JSON.stringify(await run(env, 'compare_event', { event: EV })), calls = t.calls.length, writes = t.store.writes;
	t.advance(3600000);
	const off = { ...env, offline: true, fetch: async () => { throw new TypeError('kein Netz'); } };
	r = await run(off, 'run_event', { event: EV });
	assert.equal(r.done, true);
	assert.equal(JSON.stringify(await run(off, 'compare_event', { event: EV })), before);
	assert.deepEqual([t.calls.length, t.store.writes], [calls, writes]);

	// Ausfall der Quelle nach Ablauf des Zwischenspeichers: Lauf endet, Stand bleibt, Hinweis steht an der Option
	t.advance(8 * 86400000);
	const down = { ...env, fetch: async () => new Response('kaputt', { status: 502 }) };
	r = await run(down, 'run_event', { event: EV });
	assert.equal(r.done, true);
	const after = await run(down, 'compare_event', { event: EV });
	assert.equal(after.rows.find((x) => x.group.includes('budapest')).modes.bahn.parts.length, 1);
	assert.match([...t.store.docs.option.values()].find((o) => o.id === bahn.id).source.note, /HTTP 502.*Zwischenspeicher/);
	assert.equal([...t.store.docs.option.values()].find((o) => o.id === bahn.id).selected, true);
});

test('run_event lässt sich fortsetzen', async () => {
	const t = makeEnv(), EV = 'ev-schulbruecke-luebeck-2027';
	await setup(t);
	const real = Date.now;
	let tick = 0;
	Date.now = () => (tick += 600); // jede Zeitabfrage „dauert“ 0,6 s → nach zwei Gruppen ist die Zeit um
	try {
		let r = await run(t.env, 'run_event', { event: EV, budgetMs: 1000 }), seen = r.progress.map((g) => g.group), rounds = 1;
		assert.equal(r.done, false);
		while (!r.done) { r = await run(t.env, 'run_event', { event: EV, budgetMs: 1000, after: r.after }); seen.push(...r.progress.map((g) => g.group)); rounds++; }
		assert.equal(new Set(seen).size, 7);
		assert.equal(seen.length, 7, 'keine Gruppe doppelt');
		assert.ok(rounds > 2);
	} finally { Date.now = real; }
});

test('Orte werden ohne Handeingabe zugeordnet: Projektwoche beim Speichern, Schulen beim Import', async () => {
	const hits = { STOP: [{ type: 'STOP', name: 'Budapest-Keleti', id: 'hu_keleti', lat: 47.5, lon: 19.08, country: 'HU', modes: ['RAIL'] }], 'PLACE,ADDRESS': [{ type: 'PLACE', name: 'Budapest', lat: 47.4979, lon: 19.0402, country: 'HU' }] };
	const fetch = async (url) => { const u = new URL(url); return new Response(JSON.stringify(u.pathname.endsWith('/geocode') ? (u.searchParams.get('text') === 'Budapest' ? hits[u.searchParams.get('type')] : []) : { itineraries: [] }), { status: 200, headers: { 'content-type': 'application/json' } }); };
	const { env } = makeEnv({ fetch });
	const e = await run(env, 'upsert_event', { name: 'Woche', place: 'Budapest', arrivalDate: '2027-01-21', departureDate: '2027-01-29' });
	assert.deepEqual([e.lat, e.lon, e.station.name, e.airports[0]], [47.4979, 19.0402, 'Budapest-Keleti', 'BUD']);
	await assert.rejects(run(env, 'upsert_event', { name: 'Nirgendwo', place: 'Xyz', arrivalDate: '2027-01-21', departureDate: '2027-01-29' }), /nicht gefunden/);
	// Ort geändert, keine Koordinaten mitgegeben → neu suchen statt alte behalten
	await assert.rejects(run(env, 'upsert_event', { id: e.id, place: 'Xyz' }), /nicht gefunden/);

	const imported = await run(env, 'import_groups', { event: e.id, csv: 'schule;ort;land;schueler;begleitungen\nA;Budapest;HU;6;1\nB;Budapest;PL;6;1' });
	assert.equal(imported.budgets.computed, 1);
	assert.match(imported.budgets.open[0].message, /Budapest.*PL.*nicht gefunden/, 'falsches Land wird nicht geraten');
	const s = (await run(env, 'list_groups', { event: e.id })).find((g) => g.school.name === 'A').school;
	assert.deepEqual([s.lat, s.station.name, s.confirmed], [47.4979, 'Budapest-Keleti', false], 'bleibt als ungeprüft markiert');
	const r = await run(env, 'run_event', { event: e.id });
	const [a, b] = r.progress.map((g) => g.steps[0]);
	assert.deepEqual([a.step, a.ok, b.step, b.ok], ['budget', true, 'ort', false], 'nur der offene Ort wird erneut geprüft');
});

test('Reisetag zuerst, dann Vergleichsdaten; knappe Umstiege werden als Verstoß gespeichert', async () => {
	const leg = (mode, from, to, a, b) => ({ mode, startTime: a, endTime: b, displayName: mode, agencyName: 'Bahn', from: { name: from, tz: 'Europe/Berlin' }, to: { name: to, tz: 'Europe/Berlin' } });
	const trip = (legs) => ({ startTime: legs[0].startTime, endTime: legs.at(-1).endTime, duration: (Date.parse(legs.at(-1).endTime) - Date.parse(legs[0].startTime)) / 1000, transfers: legs.length - 1, legs });
	// gleiche Zahl an Umstiegen – einmal mit 4 Minuten Umstiegszeit, einmal 16 Minuten länger unterwegs mit 20 Minuten Umstiegszeit
	const knapp = trip([leg('RAIL', 'A', 'B', '2027-01-21T08:00:00Z', '2027-01-21T10:00:00Z'), leg('RAIL', 'B', 'C', '2027-01-21T10:04:00Z', '2027-01-21T12:00:00Z')]);
	const ruhig = trip([leg('RAIL', 'A', 'B', '2027-01-21T07:44:00Z', '2027-01-21T09:44:00Z'), leg('RAIL', 'B', 'C', '2027-01-21T10:04:00Z', '2027-01-21T12:00:00Z')]);
	const asked = [];
	const fetch = async (url) => {
		const u = new URL(url), day = (u.searchParams.get('time') ?? '').slice(0, 10);
		if (u.pathname.endsWith('/plan')) asked.push(`${u.searchParams.get('arriveBy')} ${day}`);
		// Hinreise: Fahrplan für den echten Tag vorhanden. Rückreise: nichts, egal für welchen Tag.
		const body = u.pathname.endsWith('/plan') ? { itineraries: day === '2027-01-21' ? [knapp, ruhig] : [] } : [];
		return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
	};
	const { env } = makeEnv({ fetch });
	const e = await run(env, 'upsert_event', { name: 'Woche', place: 'C', lat: 48.78, lon: 9.18, arrivalDate: '2027-01-21', departureDate: '2027-01-29' });
	const imp = await run(env, 'import_groups', { event: e.id, csv: 'schule;ort;land;schueler;begleitungen;altersgruppen;zusatztag;lat;lon\nA;A-Stadt;DE;6;1;;0;50.65;6.79' });
	const r = await run(env, 'search_connections', { group: imp.groups[0].group, mode: 'bahn' });
	assert.match(r.results.find((x) => x.dir === 'hin').message, /1 Verbindung\(en\), 1 weitere mit Verstoß$/, 'echter Tag, kein Vergleichsdatum');
	assert.match(r.results.find((x) => x.dir === 'rueck').message, /keine Verbindung|0 Verbindung/);
	assert.deepEqual(asked.filter((a) => a.startsWith('true')), ['true 2027-01-21'], 'Hinreise: eine Abfrage, kein zweiter Versuch');
	assert.equal(asked.filter((a) => a.startsWith('false')).length, 2, 'Rückreise: identische Vergleichsdaten werden nur einmal versucht');
	const g = (await run(env, 'list_groups', { event: e.id }))[0];
	assert.deepEqual(Object.keys(g.substitute), [], 'kein erfolgloses Vergleichsdatum wird gespeichert');
	const opts = (await env.store.list('option')).filter((o) => o.dir === 'hin').sort((a, b) => a.rank - b.rank);
	assert.deepEqual(opts.map((o) => o.rank), [1, 51]);
	assert.deepEqual(opts.map((o) => [o.substitute, o.date, o.legs[0].arr]), [[false, '2027-01-21', '2027-01-21T09:44:00Z'], [false, '2027-01-21', '2027-01-21T10:00:00Z']], 'ruhiger Umstieg vor knappem');
});

test('Preisstatus ki: gültig mit Betrag, Rang zwischen Anbieter und Schätzung', () => {
	const p = (status, total) => ({ total, perPerson: total, currency: 'EUR', source: 'Quelle', at: '2026-11-27T10:00:00Z', status });
	assert.equal(priceError(p('ki', 80)), null);
	assert.match(priceError(p('ki', null)), /Betrag/);
	assert.equal(bestPrice({ prices: [p('schaetzung', 99), p('ki', 80)] }).status, 'ki');
	assert.equal(bestPrice({ prices: [p('ki', 80), p('manuell', 70), p('schaetzung', 99)] }).status, 'manuell');
});
