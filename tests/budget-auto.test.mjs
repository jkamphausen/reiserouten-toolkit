/** Automatische Budgetberechnung mit einem Ersatz für die Ortssuche. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const run = (env, tool, p = {}) => TOOLS[tool].run(env, p);
const HEADER = 'schule;ort;land;schueler;begleitungen\n';
const BUDAPEST = 'Schule A;Budapest;HU;6;1';
const KRAKAU = 'Schule B;Krakau;PL;8;2';
const PLACES = {
	Budapest: { lat: 47.4979, lon: 19.0402, country: 'HU' },
	Krakau: { lat: 50.0647, lon: 19.945, country: 'PL' }
};

async function setup() {
	const calls = [];
	const fetch = async (url) => {
		const u = new URL(url);
		calls.push(u.pathname);
		assert.equal(u.hostname, 'api.transitous.org');
		assert.ok(u.pathname.endsWith('/geocode'), 'Nur Ortssuche ist erlaubt.');
		const name = u.searchParams.get('text'), place = PLACES[name];
		return Response.json(place && u.searchParams.get('type') === 'PLACE,ADDRESS' ? [{ type: 'PLACE', name, ...place }] : []);
	};
	const { env, store } = makeEnv({ fetch });
	const e = await run(env, 'upsert_event', {
		name: 'Projektwoche', place: 'Berlin', lat: 52.52, lon: 13.405, arrivalDate: '2027-06-01', departureDate: '2027-06-07'
	});
	return {
		env, store, calls, event: e.id,
		importRows: (...rows) => run(env, 'import_groups', { event: e.id, csv: HEADER + rows.join('\n') }),
		groups: () => run(env, 'list_groups', { event: e.id })
	};
}

test('Import ohne Koordinaten ordnet die Schulen zu und berechnet alle Budgets', async () => {
	const t = await setup();
	const result = await t.importRows(BUDAPEST, KRAKAU);
	const groups = await t.groups();
	assert.equal(groups.length, 2);
	for (const { school, budget } of groups) {
		assert.ok(budget?.green > 0);
		assert.ok(Number.isFinite(school.lat) && Number.isFinite(school.lon));
		assert.equal(school.confirmed, false);
	}
	assert.deepEqual(result.budgets, { computed: 2, open: [] });
	assert.equal((await t.store.list('option')).length, 0);
});

test('Ein unauffindbarer Ort bleibt als offene Berechnung im erfolgreichen Import', async () => {
	const t = await setup();
	const result = await t.importRows(BUDAPEST, 'Schule ohne Ort;Nirgendwo;DE;6;1');
	assert.equal(result.imported, 2);
	assert.deepEqual(result.errors, []);
	const groups = await t.groups();
	assert.ok(groups.find((group) => group.school.name === 'Schule A').budget);
	const missing = groups.find((group) => group.school.name === 'Schule ohne Ort');
	assert.equal(missing.budget, null);
	assert.equal(result.budgets.computed, 1);
	assert.equal(result.budgets.open.length, 1);
	assert.equal(result.budgets.open[0].group, missing.group);
	assert.match(result.budgets.open[0].message, /Nirgendwo.*nicht gefunden/);
});

test('Die Budgetberechnung holt die Ortszuordnung einer vorhandenen Gruppe nach', async () => {
	const t = await setup();
	await t.store.setProvider('transitous', false);
	await t.importRows(BUDAPEST);
	assert.equal((await t.groups())[0].school.lat, null);
	await t.store.setProvider('transitous', true);
	const { results } = await run(t.env, 'compute_budget', { event: t.event });
	assert.equal(results.length, 1);
	assert.equal(results[0].ok, true);
	assert.ok((await t.groups())[0].budget?.green > 0);
});

test('Neue Zielkoordinaten aktualisieren Luftlinie und beide Budgetbeträge', async () => {
	const t = await setup();
	// Koordinaten aus der Datei machen diesen Test unabhängig von der automatischen Ortszuordnung.
	const csv = HEADER.trimEnd() + ';lat;lon\n' + BUDAPEST + ';47.4979;19.0402';
	await run(t.env, 'import_groups', { event: t.event, csv });
	const before = (await t.groups())[0].budget;
	assert.ok(before?.km > 0 && before.green > 0 && before.nonGreen > 0);
	await run(t.env, 'upsert_event', { id: t.event, lat: PLACES.Budapest.lat, lon: PLACES.Budapest.lon });
	const after = (await t.groups())[0].budget;
	assert.deepEqual([after.km, after.green, after.nonGreen], [0, 0, 0]);
});

test('Bei ausgeschalteter Quelle bleibt das Budget offen und der Import ohne Netz erfolgreich', async () => {
	const t = await setup();
	await t.store.setProvider('transitous', false);
	const result = await t.importRows(BUDAPEST);
	assert.equal(result.imported, 1);
	assert.deepEqual(result.errors, []);
	assert.deepEqual(t.calls, []);
	assert.equal((await t.groups())[0].budget, null);
	assert.equal(result.budgets.computed, 0);
	assert.equal(result.budgets.open.length, 1);
	assert.match(result.budgets.open[0].message, /ausgeschaltet/);
});
