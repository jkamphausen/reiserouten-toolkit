/** Erasmus-Programmregeln, Fluggrenze und Preisempfehlung ohne Netz. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as calc from '../supabase/functions/_shared/reise/rechnen.ts';
import { compare, exportTable, prognose, proposal } from '../supabase/functions/_shared/reise/vergleich.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import rules from '../supabase/functions/_shared/reise/config/erasmus_2027.json' with { type: 'json' };
import { makeEnv } from './helfer.mjs';

const at = '2026-11-27T10:00:00Z';
const run = (env, name, params) => TOOLS[name].run(env, params);
const greenHint = 'Bei Green Travel sind bis zu 4 zusätzliche Reisetage förderfähig (individuelle Unterstützung).';
const flightNote = 'Flug entfällt: unter 500 km Luftlinie';

test('Die versionierten Erasmus-Pauschalen sind geprüft und die Bänder schließen aneinander an', () => {
	assert.equal(rules.programmjahr, 2027);
	assert.match(rules.quelle, /2027/);
	assert.equal(rules.geprueft_am, '2026-11-27');
	assert.equal(rules.unveraendert_gegenueber, 2026);
	for (let i = 1; i < rules.baender.length; i++) {
		assert.equal(rules.baender[i].ab_km, rules.baender[i - 1].bis_km + 1);
	}
	assert.equal(rules.baender.at(-1).bis_km, null);
});

test('Flug wird bei 500 km geprüft und bei 499 km weder gesucht noch gewertet', async () => {
	const { env, store } = makeEnv();
	let requests = 0;
	env.fetch = async () => { requests++; throw new Error('Die Flugsuche darf kein Netz verwenden.'); };
	const { id: event, lat, lon } = await run(env, 'upsert_event', {
		name: 'Projektwoche', place: 'Berlin', lat: 52.52, lon: 13.405, arrivalDate: '2027-03-11', departureDate: '2027-03-13', flightFromHours: 0
	});
	// Der winzige Aufschlag verhindert, dass die Gleitkommarechnung 500 km unterschreitet.
	const latitude = km => lat - (km + 1e-9) / 6371.0088 * 180 / Math.PI;
	const imported = await run(env, 'import_groups', { event, rows: [{ schule: 'Schule', ort: 'Start', land: 'DE',
		lat: latitude(500), lon, schueler: 6, begleitungen: 1 }] });
	const id = imported.groups[0].group;
	const [g] = await store.list('group');
	g.notes = { 'hin.bahn': 'keine Fahrplandaten', 'rueck.bahn': 'keine Fahrplandaten' };
	await store.put('group', g);
	const first = await run(env, 'search_connections', { group: id, mode: 'flug' });
	assert.ok(first.options.length >= 3);
	const selected = first.options.find(o => o.dir === 'hin');
	const manual = first.options.find(o => o.dir === 'rueck');
	await run(env, 'select_option', { option: selected.id, selected: true });
	await run(env, 'set_manual_price', { option: selected.id, total: 1 });
	await run(env, 'set_manual_price', { option: manual.id, total: 1 });

	await run(env, 'confirm_place', { school: g.school, lat: latitude(499), lon });
	const next = await run(env, 'search_connections', { group: id, mode: 'flug' });
	assert.ok(next.results.every(r => r.options === 0 && r.message === flightNote));
	const stored = await store.list('option');
	assert.deepEqual(stored.map(o => o.id).sort(), [selected.id, manual.id].sort());
	assert.ok(stored.every(o => o.stale));
	assert.equal(requests, 0);
	const cmp = await run(env, 'compare_event', { event });
	const [row] = cmp.rows;
	assert.equal(row.modes.flug.hidden, true);
	assert.equal(row.modes.flug.note, flightNote);
	assert.equal(row.light, 'offen');
	assert.equal(row.cheapest, null);
	assert.equal(row.recommended, null);
	assert.equal(cmp.sums.recommended, 0);
});

test('Mindestens eine von zwei emissionsarmen Richtungen ergibt Green Travel', () => {
	for (const [hin, rueck, green] of [['bahn', 'bahn', true], ['bahn', 'flug', true], ['flug', 'flug', false], ['fernbus', 'flug', true]]) {
		assert.equal(calc.isGreen([{ dir: 'hin', mode: hin }, { dir: 'rueck', mode: rueck }]), green);
	}
});

const event = { id: 'e', name: 'Projektwoche', place: 'Berlin', lat: 52.52, lon: 13.405, programYear: 2027,
	arrivalDate: '2027-03-11', departureDate: '2027-03-13' };
const school = { id: 's', name: 'Schule', place: 'Start', country: 'HU', lat: 47.5, lon: 19.04 };
function plan(hin, rueck, total, green, nonGreen = 60) {
	const group = { id: 'g', event: 'e', school: 's', students: 1, adults: 1, budget: {
		...calc.budget(700, 2, 2027, at), green, nonGreen
	} };
	const options = [['hin', hin], ['rueck', rueck]].map(([dir, mode]) => ({
		id: dir, dir, mode, group: 'g', rank: 1, selected: true,
		requestedDate: dir === 'hin' ? event.arrivalDate : event.departureDate,
		legs: [], hints: [], links: [], source: { name: 'Test', at }, minutes: 100, transfers: 0,
		prices: [{ status: 'manuell', total: total / 2, perPerson: total / 4, source: 'Handeingabe', at }]
	}));
	const cmp = compare(event, [school], [group], options);
	return { cmp, row: cmp.rows[0], text: () => proposal(event, school, group, options) };
}

test('Bewusst gemischte Hin- und Rückreise entscheidet mit dem Green-Travel-Budget über die Ampel', () => {
	const { row } = plan('bahn', 'flug', 90, 100);
	assert.deepEqual(row.chosen, { modes: { hin: 'bahn', rueck: 'flug' }, total: 90, status: 'manuell', green: true, budget: 100, diff: 10 });
	assert.deepEqual(row.recommended, { mode: 'gemischt', total: 90, budget: 100 });
	assert.equal(row.light, 'gruen');
	assert.equal(row.lightText, 'Budget deckt die gewählte Reise (Green Travel)');
	const red = plan('flug', 'fernbus', 110, 100, 200).row;
	assert.equal(red.light, 'rot');
	assert.equal(red.lightText, 'Budget deckt die gewählte Reise nicht');
	// Die einzige rein nicht emissionsarme Kombination nutzt zweimal Flug und ist daher nicht gemischt.
	const yellow = plan('flug', 'flug', 50, 10, 60).row;
	assert.equal(yellow.light, 'gelb');
	assert.equal(yellow.recommended.budget, 60);
});

test('Expensive Travel warnt bei 69 Prozent und ab 70 Prozent nicht mehr', () => {
	const under = plan('bahn', 'flug', 100, 69);
	assert.equal(under.row.expensive, true);
	assert.match(under.text(), /Expensive Travel prüfen: Die Pauschale deckt nur 69 % der ermittelten Kosten\./);
	const [header, row] = exportTable(under.cmp);
	assert.match(row[header.indexOf('Hinweise')], /69 %/);
	const exact = plan('bahn', 'flug', 100, 70);
	assert.equal(exact.row.expensive, false);
	assert.doesNotMatch(exact.text(), /Expensive Travel prüfen/);
});

test('Reisevorschlag und Excel weisen auf bis zu vier zusätzliche Reisetage hin', () => {
	const p = plan('bahn', 'flug', 90, 100);
	assert.ok(p.text().includes(greenHint));
	assert.match(p.text(), /gewählte Reise.*Green Travel.*100 €/i);
	const [header, row] = exportTable(p.cmp);
	assert.ok(row[header.indexOf('Hinweise')].includes(greenHint));
});

test('Budgetverlauf nennt jedes Programmjahr 2021–2027 mit Quelle, Prüfdatum, Status und sieben Bändern', () => {
	const verlauf = calc.budgetVerlauf();
	assert.deepEqual(verlauf.map(j => j.jahr), [2021, 2022, 2023, 2024, 2025, 2026, 2027]);
	for (const j of verlauf) {
		assert.match(j.quelle, new RegExp(`Programme Guide.*${j.jahr}|${j.jahr}.*Programme Guide`), String(j.jahr));
		assert.match(j.quelleUrl, /^https:\/\/erasmus-plus\.ec\.europa\.eu\//);
		assert.match(j.geprueftAm, /^\d{4}-\d{2}-\d{2}$/);
		assert.equal(j.status, 'amtlich');
		assert.deepEqual(j.stufen.map(s => s.vonKm), [10, 100, 500, 2000, 3000, 4000, 8000]);
	}
	const band = (jahr, vonKm) => verlauf.find(j => j.jahr === jahr).stufen.find(s => s.vonKm === vonKm);
	assert.deepEqual(band(2023, 500), { vonKm: 500, bisKm: 1999, green: 320, nonGreen: 275 });
	assert.deepEqual(band(2024, 500), { vonKm: 500, bisKm: 1999, green: 417, nonGreen: 309 });
	assert.deepEqual(band(2021, 10), { vonKm: 10, bisKm: 99, green: null, nonGreen: 23 });
	assert.equal(band(2022, 4000).green, null);
	assert.deepEqual(band(2026, 8000), { vonKm: 8000, bisKm: null, green: 1735, nonGreen: 1735 });
	assert.deepEqual(verlauf[6].stufen, verlauf[5].stufen);
	assert.match(verlauf[0].hinweis, /0–99 km/);
});

test('Prognose je Projektwoche stellt die empfohlenen Reisen dem passenden Budget gegenüber', () => {
	const spaeter = { ...event, id: 'f', name: 'Später', arrivalDate: '2028-05-02', departureDate: '2028-05-06' };
	const zweite = { ...school, id: 's2', name: 'Zweite Schule' };
	const budget = { ...calc.budget(700, 2, 2027, at), green: 100, nonGreen: 60 };
	const groups = [
		{ id: 'g', event: 'e', school: 's', students: 1, adults: 1, budget },
		{ id: 'g2', event: 'e', school: 's2', students: 2, adults: 0, budget }
	];
	const stand = '2026-11-20T08:00:00Z';
	const options = ['hin', 'rueck'].map(dir => ({
		id: dir, dir, mode: 'bahn', group: 'g', rank: 1, selected: false,
		requestedDate: dir === 'hin' ? event.arrivalDate : event.departureDate,
		legs: [], hints: [], links: [], source: { name: 'Test', at }, minutes: 100, transfers: 0,
		prices: [{ status: dir === 'hin' ? 'tarif' : 'schaetzung', total: 45, perPerson: 22.5, source: 'Test', at: dir === 'hin' ? stand : at }]
	}));
	const wochen = prognose([spaeter, event], [school, zweite], groups, options);
	assert.deepEqual(wochen.map(w => w.event.id), ['e', 'f']);
	assert.deepEqual(wochen[0], {
		event: { id: 'e', name: 'Projektwoche', place: 'Berlin', arrivalDate: '2027-03-11', departureDate: '2027-03-13', programYear: 2027 },
		jahr: 2027, schulen: 2, personen: 4, mitPrognose: 1, prognose: 90, budget: 100, differenz: 10, anteil: 0.9,
		ampel: { gruen: 1, gelb: 0, rot: 0, offen: 1 }, status: { schaetzung: 1 }, stand: at
	});
	assert.deepEqual({ ...wochen[1], event: null }, {
		event: null, jahr: 2028, schulen: 0, personen: 0, mitPrognose: 0, prognose: null, budget: null, differenz: null, anteil: null,
		ampel: { gruen: 0, gelb: 0, rot: 0, offen: 0 }, status: {}, stand: null
	});
});

test('analysis liefert Prognose und Budgetverlauf nur lesend', async () => {
	const { env, store } = makeEnv();
	await store.put('event', { ...event, tz: 'Europe/Berlin', flightFromHours: 12 });
	assert.equal(TOOLS.analysis.min, 'viewer');
	assert.equal(TOOLS.analysis.writes, false);
	const writes = store.writes;
	const result = await run(env, 'analysis', {});
	assert.equal(store.writes, writes);
	assert.deepEqual(result.prognose.map(w => [w.event.id, w.jahr, w.prognose]), [['e', 2027, null]]);
	assert.equal(result.budgetVerlauf.length, 7);
	assert.equal(result.stand, '2026-11-27T10:00:00.000Z');
	assert.match(result.quelle, /Vergleich/);
});
