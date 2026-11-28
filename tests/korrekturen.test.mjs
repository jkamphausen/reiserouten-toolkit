/** Machbarkeit, Flugkandidaten, Vergleichsdaten und Empfehlungen ohne Netz. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import * as calc from '../supabase/functions/_shared/reise/rechnen.ts';
import { planUrl } from '../supabase/functions/_shared/reise/quellen.ts';
import { compare } from '../supabase/functions/_shared/reise/vergleich.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const tz = 'Europe/Berlin', dir = 'hin', day = '2027-03-04';
const when = (time, date = day) => `${date}T${time}:00+01:00`;
const whenUtc = (time, date) => new Date(when(time, date)).toISOString();
const run = (env, tool, params) => TOOLS[tool].run(env, params);
const ctx = { dir, tz, deadline: new Date(when('18:00')) };
const wait = (arr, dep) => ({ dep: null, arr: null, legs: [{ arr, to: 'Halle', toTz: tz }, { dep, from: 'Halle' }] });

test('Ein Umstieg braucht mindestens zehn Minuten', () => {
	assert.deepEqual(calc.violations(wait(when('12:00'), when('12:09')), ctx), ['Umstieg in Halle nur 9 min (mindestens 10)']);
	assert.deepEqual(calc.violations(wait(when('12:00'), when('12:10')), ctx), []);
});
test('Lange Nachtaufenthalte zählen auch dann, wenn nur ein Teil der Wartezeit nachts liegt', () => {
	assert.deepEqual(calc.violations(wait(when('23:30'), when('00:31', '2027-03-05')), ctx), ['1 h 01 Wartezeit in Halle zwischen 23:00 und 05:00']);
	assert.deepEqual(calc.violations(wait(when('23:30'), when('00:30', '2027-03-05')), ctx), []);
	assert.equal(calc.violations(wait(when('22:30'), when('23:40')), ctx).length, 1);
	assert.deepEqual(calc.violations(wait(when('14:00'), when('16:00')), ctx), []);
	assert.deepEqual(calc.violations({ dep: when('23:30'), arr: when('04:00', '2027-03-05'), legs: [{}] }, {
		...ctx, deadline: new Date(when('18:00', '2027-03-05'))
	}), []);
});
test('Die Frist wird in der Zielzeitzone für beide Richtungen ausgegeben', () => {
	assert.deepEqual(calc.violations({ dep: null, arr: when('19:42'), legs: [] }, ctx), ['Ankunft 19:42 – nach der spätesten Ankunft 18:00']);
	assert.deepEqual(calc.violations({ dep: when('09:10'), arr: null, legs: [] }, {
		dir: 'rueck', tz, deadline: new Date(when('10:00'))
	}), ['Abfahrt 09:10 – vor der frühesten Abfahrt 10:00']);
});
test('Tageshinweise unterscheiden Nachtfahrt und Zusatznacht in beiden Richtungen', () => {
	const note = (dir, dep, arr, day) => calc.dayNote({ dep, arr, legs: [{ fromTz: tz, toTz: tz }] }, { dir, day, tz });
	assert.equal(note('hin', when('23:00', '2027-03-03'), when('08:00'), day), 'Abfahrt am Vortag (Mi 03.03.), Fahrt über Nacht');
	assert.equal(note('hin', when('12:00', '2027-03-03'), when('16:00', '2027-03-03'), day), 'Ankunft am Vortag (Mi 03.03.) – Zusatznacht am Zielort');
	assert.equal(note('rueck', when('20:00', '2027-03-12'), when('01:00', '2027-03-13'), '2027-03-12'), 'Ankunft am Folgetag (Sa 13.03.), Fahrt über Nacht');
	assert.equal(note('rueck', when('10:00', '2027-03-13'), when('16:00', '2027-03-13'), '2027-03-12'), 'Abfahrt am Folgetag (Sa 13.03.) – Zusatznacht am Zielort');
	assert.equal(note('hin', when('08:00'), when('16:00'), day), null);
});

function trip(date, times, mode = 'RAIL'){
	const legs = times.map(([dep, arr], i) => ({
		mode, startTime: whenUtc(dep, date), endTime: whenUtc(arr, date), displayName: mode,
		from: { name: i ? 'Halle' : 'Start', tz }, to: { name: i < times.length - 1 ? 'Halle' : 'Ziel', tz }
	}));
	const startTime = legs[0].startTime, endTime = legs.at(-1).endTime;
	return { legs, startTime, endTime, duration: (Date.parse(endTime) - Date.parse(startTime)) / 1000, transfers: legs.length - 1 };
}
const tight = date => trip(date, [['12:00', '13:00'], ['13:06', '14:00']]);
const easy = date => trip(date, [['10:00', '11:00'], ['11:25', '15:00']]);

async function setup(reply, { lat = 47.4979, lon = 19.0402 } = {}){
	const asked = [];
	const { env, store } = makeEnv({ fetch: async url => {
		const u = new URL(url);
		assert.equal(u.hostname, 'api.transitous.org');
		assert.match(u.pathname, /\/plan$/);
		const date = u.searchParams.get('time').slice(0, 10), hin = u.searchParams.get('arriveBy') === 'true';
		asked.push(date);
		return Response.json({ itineraries: reply(date, hin) });
	} });
	const { id: event } = await run(env, 'upsert_event', {
		name: 'Projektwoche', place: 'Berlin', lat: 52.52, lon: 13.405, arrivalDate: day, departureDate: '2027-03-12', flightFromHours: 0
	});
	const imported = await run(env, 'import_groups', { event, rows: [{ schule: 'Schule', ort: 'Start', land: 'HU', schueler: 6, begleitungen: 1, lat, lon }] });
	const group = imported.groups[0].group;
	const search = (more = {}) => run(env, 'search_connections', { group, dir, mode: 'bahn', ...more });
	const row = async () => (await run(env, 'compare_event', { event })).rows[0];
	return { env, store, asked, event, group, search, row };
}

test('Machbare Bahnverbindungen stehen vor schnelleren Verbindungen mit Verstoß und zählen im Vergleich', async () => {
	const t = await setup(date => [tight(date), easy(date)]);
	const { options } = await t.search();
	assert.deepEqual(options.map(o => [o.rank, o.violations?.length]), [[1, 0], [51, 1]]);
	assert.equal((await t.row()).modes.bahn.parts[0].option, options[0].id);
});

test('Nur eine bewusste Auswahl lässt Verbindungen mit Verstoß im Vergleich zählen', async () => {
	const t = await setup(date => [tight(date)]);
	const { options } = await t.search({ dir: null });
	let row = await t.row();
	assert.equal(row.modes.bahn.total, null);
	assert.equal(row.modes.bahn.note, 'keine machbare Verbindung gefunden (1 mit Verstoß)');
	for (const option of options) await run(t.env, 'select_option', { option: option.id, selected: true });
	row = await t.row();
	assert.ok(row.modes.bahn.total > 0);
	assert.ok(row.modes.bahn.parts.every(part => part.violations.length === 1));
});

test('Fremdpreise für eine nicht gewählte Verbindung mit Verstoß werden abgelehnt', async () => {
	const t = await setup(date => [tight(date)]);
	const { options: [option] } = await t.search();
	await assert.rejects(run(t.env, 'fetch_prices', { option: option.id, source: 'transitous' }), e => e.status === 422 && /nicht machbar/.test(e.message));
});

test('Flughafenkandidaten liegen im Radius und Paare sind je Größenklasse nach Dauer sortiert', async () => {
	const place = { lat: 47.4979, lon: 19.0402 };
	const near = calc.airportsNear(place, 250, 5);
	assert.ok(near.length > 1 && near.length <= 5);
	assert.ok(near.every(airport => calc.haversine(place, airport) <= 250));
	const t = await setup(date => [easy(date)]);
	await t.search();
	const { options } = await t.search({ mode: 'flug' });
	assert.equal(options.length, 3);
	const largeCount = o => o.legs[1].line.split(' → ').filter(code => calc.airport(code).large).length;
	assert.ok(options.every((o, i) => o.rank === i + 1 && o.estimated));
	for (let i = 1; i < options.length; i++) {
		const prev = options[i - 1], next = options[i];
		assert.ok(largeCount(prev) > largeCount(next) || (largeCount(prev) === largeCount(next) && prev.minutes <= next.minutes));
	}
});
test('Fehlt ein Flughafen im Umkreis, bleibt die Flugsuche offen', async () => {
	const t = await setup(date => [easy(date)], { lat: 0, lon: 0 });
	await t.search();
	const result = await t.search({ mode: 'flug' });
	assert.equal(result.options.length, 0);
	assert.match(result.results[0].message, /kein Flughafen im Umkreis von 250 km/);
});

test('Am Reisetag ohne Fahrten gilt der erste erfolgreiche Versuch am gleichen Wochentag', async () => {
	const t = await setup(date => date === day ? [easy('2027-03-03')] : [easy(date)]);
	const { options: [option], results: [result] } = await t.search();
	assert.doesNotMatch(result.message, /weitere mit Verstoß/);
	assert.deepEqual(t.asked, [day, '2026-12-10']);
	assert.equal(option.substitute, true);
	assert.equal(option.date, t.asked[1]);
});
test('Nach höchstens drei erfolglosen Tagen nennt die Notiz Reise- und Vergleichsdaten', async () => {
	const t = await setup(() => [easy('2027-03-03')]);
	const { options } = await t.search();
	assert.deepEqual(t.asked, [day, '2026-12-10', '2026-12-03']);
	assert.equal(calc.travelDates(day, '2026-11-27', '2026-12-03').length, 2, 'doppelte Vergleichsdaten entfallen');
	assert.equal(options.length, 0);
	assert.match((await t.row()).modes.bahn.note, /keine Fahrplandaten.*04\.03\.2027.*10\.12\.2026.*03\.12\.2026/);
});

test('Die Differenz folgt der Ampel-Empfehlung und nutzt das passende Budget', () => {
	const budget = { green: 100, nonGreen: 60 };
	const event = { id: 'e' }, school = { id: 's', name: 'Schule' };
	const group = { id: 'g', event: 'e', school: 's', students: 1, adults: 1, budget };
	const summary = totals => compare(event, [school], [group], Object.entries(totals).flatMap(([mode, total]) =>
		['hin', 'rueck'].map(dir => ({
			id: dir + mode, group: 'g', mode, dir, rank: 1,
			prices: [{ status: 'schaetzung', total: total / 2 }]
		}))));
	for (const [totals, mode, amount, cap, diff] of [
		[{ bahn: 90, fernbus: 40 }, 'bahn', 90, 100, 10],
		[{ bahn: 110, fernbus: 90, flug: 50 }, 'fernbus', 90, 100, 10],
		[{ bahn: 120, fernbus: 130, flug: 70 }, 'flug', 70, 60, -10]
	]){
		const { rows: [row], sums } = summary(totals);
		assert.deepEqual(row.recommended, { mode, total: amount, budget: cap });
		assert.equal(row.diff, diff);
		assert.equal(sums.recommended, amount);
	}
});

test('Oberfläche, Beschreibungen und Konfiguration verwenden Vergleichsdatum', () => {
	const shared = 'supabase/functions/_shared/reise';
	const paths = ['reiserouten-toolkit.html', 'README.md', 'mcp/server.mjs', ...readdirSync(shared + '/config').map(f => shared + '/config/' + f)];
	for (const path of paths) assert.doesNotMatch(readFileSync(path, 'utf8'), /Ersatztag/, path);
	for (const file of readdirSync(shared).filter(f => f.endsWith('.ts'))){
		const code = readFileSync(shared + '/' + file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
		assert.doesNotMatch(code, /Ersatztag/, file);
	}
	assert.match(readFileSync(paths[0], 'utf8'), /Vergleichsdatum/);
});

test('Eine Namensänderung lässt manuell gesetzte Zielflughäfen stehen', async () => {
	const t = await setup(() => []);
	await run(t.env, 'upsert_event', { id: t.event, airports: ['HAM'] });
	const changed = await run(t.env, 'upsert_event', { id: t.event, name: 'Neuer Name' });
	assert.equal(changed.name, 'Neuer Name');
	assert.deepEqual(changed.airports, ['HAM']);
});

test('Die Fahrplanabfrage übergibt die Mindestumstiegszeit in Minuten', () => {
	const url = new URL(planUrl({ from: '52.52,13.405', to: '52.28,7.44', time: whenUtc('18:00'), arriveBy: true, mode: 'bahn' }));
	assert.equal(url.searchParams.get('minTransferTime'), '10');
});

test('Zwei Nächte unterwegs werden auf Hin- und Rückfahrt ausgewiesen', () => {
	const legs = [{ fromTz: tz, toTz: tz }];
	const outbound = { legs, dep: when('08:00', '2027-03-02'), arr: when('16:00') };
	const inbound = { legs, dep: when('10:00', '2027-03-12'), arr: when('16:00', '2027-03-14') };
	assert.equal(calc.dayNote(outbound, { dir: 'hin', day, tz }), 'Abfahrt 2 Tage vorher (Di 02.03.), 2 Nächte unterwegs');
	assert.equal(calc.dayNote(inbound, { dir: 'rueck', day: '2027-03-12', tz }), 'Ankunft 2 Tage später (So 14.03.), 2 Nächte unterwegs');
});

test('Zwei große Flughäfen haben Vorrang vor schnelleren Flugabschätzungen mit kleinem Flughafen', async () => {
	const t = await setup(date => [easy(date)]);
	const { school } = (await run(t.env, 'list_groups', { event: t.event }))[0];
	await run(t.env, 'confirm_place', { school: school.id, lat: school.lat, lon: school.lon, airports: ['DEB', 'SLD'] });
	await run(t.env, 'upsert_event', { id: t.event, airports: ['ERF', 'HDF'] });
	await t.search();
	const { options } = await t.search({ mode: 'flug' });
	assert.equal(options[0].rank, 1);
	assert.equal(options[0].legs[1].line, 'DEB → ERF');
	assert.ok(options[1].minutes < options[0].minutes);
	assert.equal(options[0].source.name, 'Eigene Berechnung (Abschätzung ohne Flugplandaten; ob die Strecke geflogen wird, ist nicht geprüft)');
});

test('Die Notiz bei fehlenden Fahrplandaten nennt alle Daten im Format TT.MM.JJJJ', async () => {
	const t = await setup(() => []);
	await t.search();
	assert.match((await t.row()).modes.bahn.note, /keine Fahrplandaten für den 04\.03\.2027 und die Vergleichsdaten 10\.12\.2026, 03\.12\.2026/);
});
