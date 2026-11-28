/** Straße: Strecke und Fahrzeit für Pkw und Reisebus – Abschätzung aus der Luftlinie, mit Schlüssel über openrouteservice. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as q from '../supabase/functions/_shared/reise/quellen.ts';
import { validate } from '../supabase/functions/_shared/reise/modell.ts';
import { haversine } from '../supabase/functions/_shared/reise/rechnen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const run = (env, action, input = {}) => TOOLS[action].run(env, input);
const id = '22222222-2222-4222-8222-222222222222';
const von = { lat: 52.52, lon: 13.405 }, nach = { lat: 48.78, lon: 9.18 };
const input = { von, nach, datum: '2027-03-11' };

test('Fahrzeit mit Pausen: Pkw alle zwei Stunden, Reisebus nach den Lenkzeitregeln', () => {
	const pkw = q.strasse(600, 'pkw', 'schaetzung');
	assert.deepEqual(pkw, { km: 600, fahrzeitMin: 424, pausenMin: 45, gesamtMin: 469, grundlage: 'schaetzung', hinweise: [] });
	const bus = q.strasse(600, 'reisebus', 'schaetzung');
	assert.deepEqual([bus.fahrzeitMin, bus.pausenMin, bus.gesamtMin, bus.hinweise], [514, 45, 559, []]);
	const weit = q.strasse(700, 'reisebus', 'schaetzung');
	assert.deepEqual([weit.fahrzeitMin, weit.pausenMin], [600, 90]);
	assert.match(weit.hinweise[0], /über 9 h Lenkzeit/);
	// Eine gemessene Fahrzeit (Routing) geht vor der Durchschnittsgeschwindigkeit.
	assert.deepEqual([q.strasse(600, 'pkw', 'route', 300).fahrzeitMin, q.strasse(600, 'pkw', 'route', 300).pausenMin], [300, 30]);
	assert.equal(q.strasse(50, 'pkw', 'schaetzung').pausenMin, 0);
});

test('Pkw- und Reisebus-Modell schätzen aus der Luftlinie, ohne Netz', async () => {
	const t = makeEnv(), luft = haversine(von, nach);
	for (const [tool, fahrzeug] of [['pkw_modell', 'pkw'], ['reisebus_modell', 'reisebus']]) {
		const r = await q.runTool(t.env, tool, input, { run: id });
		assert.equal(r.status, 'ok', tool);
		assert.deepEqual(r.daten, { ...q.strasse(luft * 1.3, fahrzeug, 'schaetzung'), luftlinieKm: Math.round(luft) });
		assert.match(r.kurz, /^ca\. [\d.]+ km, \d+ h \d\d/);
		assert.match(r.kurz, /geschätzt aus der Luftlinie/);
	}
	assert.equal(t.calls.length, 0);
	for (const tool of ['pkw_modell', 'reisebus_modell']) {
		assert.deepEqual([q.Q[tool].modul, q.Q[tool].lauf, q.Q[tool].liefert], [true, true, 'Strecke und Fahrzeit (Abschätzung)']);
	}
});

test('Der Lauf hält Strecke und Fahrzeit an der Gruppe fest, mit Quelle und Stand', async () => {
	const t = makeEnv();
	const { id: event } = await run(t.env, 'upsert_event', { name: 'Woche', place: 'Ziel', lat: nach.lat, lon: nach.lon, arrivalDate: '2027-03-11', departureDate: '2027-03-13' });
	const { groups } = await run(t.env, 'import_groups', { event, rows: [{ schule: 'A', ort: 'A', land: 'DE', lat: von.lat, lon: von.lon, schueler: 3, begleitungen: 1 }] });
	const group = groups[0].group;
	const r = await run(t.env, 'run_event', { event, only: 'pkw_modell' });
	assert.deepEqual(r.progress[0].steps.map(s => [s.step, s.provider, s.state]), [['strasse.pkw', 'pkw_modell', 'ok']]);
	let g = t.store.docs.group.get(group);
	assert.deepEqual(Object.keys(g.road), ['pkw']);
	assert.deepEqual([g.road.pkw.basis, g.road.pkw.source, g.road.pkw.at], ['schaetzung', 'Pkw-Modell', '2026-11-27T10:00:00.000Z']);
	assert.equal(g.road.pkw.km, Math.round(haversine(von, nach) * 1.3));
	assert.equal(validate('group', g), null);
	await run(t.env, 'run_event', { event, only: 'reisebus_modell' });
	g = t.store.docs.group.get(group);
	assert.deepEqual(Object.keys(g.road).sort(), ['pkw', 'reisebus']);
	assert.ok(g.road.reisebus.minutes > g.road.pkw.minutes);
	// Ausgeschaltet: Der Schritt wird übersprungen, der alte Stand bleibt.
	await run(t.env, 'set_provider', { provider: 'pkw_modell', enabled: false });
	const off = await run(t.env, 'run_event', { event, only: 'pkw_modell' });
	assert.equal(off.progress[0].steps[0].state, 'uebersprungen');
	assert.ok(t.store.docs.group.get(group).road.pkw);
});

test('Straßenangaben einer Gruppe brauchen Quelle, Stand und plausible Werte', () => {
	const g = { id: 'gr-1', event: 'ev-1', school: 'sc-1', students: 3, adults: 1, ages: '', extraDay: 0, budget: null, substitute: {}, notes: {} };
	const road = { km: 600, minutes: 469, breakMinutes: 45, basis: 'schaetzung', source: 'Pkw-Modell', at: '2026-11-27T10:00:00Z', notes: [] };
	assert.equal(validate('group', g), null);
	assert.equal(validate('group', { ...g, road: { pkw: road } }), null);
	for (const bad of [{ ...road, source: '' }, { ...road, at: 'gestern' }, { ...road, km: -1 }, { ...road, basis: 'geraten' }, { ...road, notes: ['x'.repeat(301)] }]) {
		assert.ok(validate('group', { ...g, road: { pkw: bad } }));
	}
	assert.ok(validate('group', { ...g, road: { fahrrad: road } }));
});
