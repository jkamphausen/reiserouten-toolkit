/** Werkzeug-Register, Aufrufe und Läufe mit einem Netz-Ersatz. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import * as q from '../supabase/functions/_shared/reise/quellen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const run = (env, action, input = {}) => TOOLS[action].run(env, input);
const id = '11111111-1111-4111-8111-111111111111';
const input = { von: { lat: 52, lon: 13 }, nach: { lat: 50, lon: 10 }, datum: '2027-03-11' };
const itinerary = { startTime: '2027-03-11T08:00Z', endTime: '2027-03-11T10:00Z', duration: 7200, legs: [] };
const good = () => Response.json({ itineraries: [itinerary] });
const response = (status, wait) => new Response('Fehler', { status, headers: wait ? { 'Retry-After': wait } : {} });
function fake(...responses) {
	const calls = [];
	const t = makeEnv({ fetch: async (url) => { calls.push(String(url)); return (responses.shift() ?? good)(); } });
	return { ...t, requests: calls, call: (arg = input, lauf = { run: id }) => q.runTool(t.env, 'transitous', arg, lauf) };
}
async function week(env) {
	const { id: event } = await run(env, 'upsert_event', { name: 'Woche', place: 'Ziel', lat: 50, lon: 10, arrivalDate: '2027-03-11', departureDate: '2027-03-13' });
	const { groups } = await run(env, 'import_groups', { event, rows: ['A', 'B'].map(schule =>
		({ schule, ort: schule, land: 'DE', lat: 52, lon: 13, schueler: 3, begleitungen: 1 })) });
	return { event, group: groups[0].group };
}

test('Register führt alle Werkzeuge mit vollständig beschriebenen Regeln', () => {
	assert.deepEqual(Object.keys(q.Q).sort(), 'transitous formel links manuell belege_historie ezb_kurs tarifregel duffel aerodatabox serpapi_flights regiojet db_vendo ors_strasse reisebus_modell pkw_modell ki_recherche'.split(' ').sort());
	for (const c of Object.values(q.Q)) {
		for (const field of 'name kategorie rechtsstatus liefert reihenfolge an modul lauf nur_auf_klick schluessel abstand_ms tageslimit monatslimit cache_stunden kosten_cent_je_aufruf monatsdeckel_cent'.split(' ')) assert.ok(Object.hasOwn(c, field), field);
		if (c.rechtsstatus === 'inoffiziell') assert.equal(c.an, false);
		if (c.schluessel) assert.match(c.schluessel, /^[A-Z_]+$/);
		if (c.kategorie === 'preis') assert.ok(c.cache_stunden >= 6 && c.cache_stunden <= 24);
		if (c.kategorie === 'fahrplan') assert.equal(c.cache_stunden, 168);
		if (['strasse', 'flugplan'].includes(c.kategorie)) assert.equal(c.cache_stunden, 720);
	}
	for (const id of ['ors_strasse', 'duffel', 'serpapi_flights', 'aerodatabox', 'regiojet']) {
		assert.equal(q.Q[id].modul, true, id);
		assert.equal(q.Q[id].lauf, true, id);
	}
	assert.equal(q.Q.duffel.an, false);
	assert.equal(q.Q.regiojet.an, false);
	assert.equal(q.Q.regiojet.rechtsstatus, 'grauzone');
	assert.equal(q.Q.db_vendo.modul, false);
	assert.equal(q.Q.db_vendo.lauf, false);
	assert.equal(q.Q.serpapi_flights.rechtsstatus, 'grauzone');
});

test('Transitous liefert Verbindungen und protokolliert Cache-Treffer', async () => {
	const t = fake();
	const r = await t.call(q.MODULE.transitous.beispiel);
	assert.equal(r.status, 'ok');
	assert.equal(r.daten.verbindungen.length, 1);
	assert.deepEqual([r.quelle, r.kosten], ['Transitous', 0]);
	assert.ok(r.stand && r.kurz);
	await t.call(q.MODULE.transitous.beispiel);
	assert.deepEqual(t.store.entries.map(e => e.state), ['gestartet', 'ok', 'gestartet', 'cache', 'ok']);
	assert.equal(t.requests.length, 1);
});

test('Normalisierung, Basis und frischer Aufruf steuern den Cache', async () => {
	const t = fake();
	await t.call();
	assert.equal((await t.call({ datum: input.datum, nach: input.nach, von: { name: 'Ort', ...input.von } })).cache, true);
	t.env.base = () => 'https://ersatz.example';
	assert.equal((await t.call()).cache, false);
	assert.equal((await t.call(input, { run: id, fresh: true })).cache, false);
	assert.equal(t.requests.length, 3);
});

test('Projektwochenschalter überschreibt den Arbeitsbereich und lässt sich löschen', async () => {
	const t = fake(), { event } = await week(t.env);
	const set = (enabled, event) => run(t.env, 'set_provider', { provider: 'transitous', enabled, event });
	await set(false);
	assert.match((await t.call()).grund, /Arbeitsbereich/);
	assert.equal(t.requests.length, 0);
	await set(true, event);
	assert.equal((await t.call(input, { run: id, event })).status, 'ok');
	await set(true);
	await set(false, event);
	assert.match((await t.call(input, { run: id, event })).grund, /Projektwoche/);
	await set(null, event);
	assert.equal((await t.call(input, { run: id, event })).status, 'ok');
});

async function priced(fn) {
	const cfg = q.Q.duffel, previous = { ...cfg };
	const modul = q.MODULE.duffel;
	Object.assign(cfg, { an: true, modul: true, lauf: true, basis: 'https://example.org', kosten_cent_je_aufruf: 500, monatsdeckel_cent: 1200, cache_stunden: 0 });
	q.MODULE.duffel = { beispiel: input, async run(ctx) { const key = await ctx.secret(); return { daten: await ctx.get(ctx.basis, { headers: { Authorization: key } }), leer: false, kurz: key }; } };
	try { await fn(); }
	finally {
		Object.assign(cfg, previous);
		if (previous.basis === undefined) delete cfg.basis;
		if (modul) q.MODULE.duffel = modul;
		else delete q.MODULE.duffel;
	}
}
test('Schlüssel werden geprüft und nie in Ergebnissen oder Protokollen ausgegeben', async () => {
	await priced(async () => {
		const key = 'wegwerfwert-4711', t = fake(() => Response.json({ echoed: key }));
		const call = () => q.runTool(t.env, 'duffel', input, { run: id });
		assert.match((await call()).grund, /Schlüssel DUFFEL_API_KEY ist nicht hinterlegt/);
		t.env.secret = () => key;
		const r = await call();
		assert.equal(r.status, 'ok');
		assert.ok(!JSON.stringify([r, t.store.entries, [...t.store.cache.values()]]).includes(key));
	});
});
test('Schlüssel liegen im Tresor: der Owner setzt und löscht sie, niemand liest sie zurück', async () => {
	await priced(async () => {
		const key = 'duffel_test_wegwerf-4711', sent = [];
		const t = makeEnv({ fetch: async (_url, init) => { sent.push(new Headers(init.headers).get('Authorization')); return Response.json({ ok: true }); } });
		const status = async () => (await run(t.env, 'provider_status')).providers.find(p => p.id === 'duffel').key;
		assert.equal(TOOLS.set_provider_key.min, 'owner');
		assert.deepEqual([(await status()).set, (await status()).source], [false, null]);
		await assert.rejects(run(t.env, 'set_provider_key', { provider: 'duffel', value: 'kurz' }), /Schlüssel/);
		await assert.rejects(run(t.env, 'set_provider_key', { provider: 'duffel', value: 'mit leer zeichen' }), /Schlüssel/);
		await assert.rejects(run(t.env, 'set_provider_key', { provider: 'formel', value: key }), /braucht keinen Schlüssel/);
		await assert.rejects(run(t.env, 'set_provider_key', { provider: 'gibtsnicht', value: key }), /unbekannt/);
		const saved = await run(t.env, 'set_provider_key', { provider: 'duffel', value: `  ${key}\n` });
		assert.deepEqual(saved, { provider: 'duffel', set: true });
		assert.deepEqual([...t.store.keys.keys()], ['REISE_DUFFEL_API_KEY']);
		const key1 = await status();
		assert.deepEqual([key1.set, key1.source, key1.updatedAt], [true, 'tresor', '2026-11-27T10:00:00.000Z']);
		const r = await q.runTool(t.env, 'duffel', input, { run: id });
		assert.equal(r.status, 'ok');
		assert.deepEqual(sent, [key]);
		assert.ok(!JSON.stringify([saved, r, await run(t.env, 'provider_status'), t.store.entries]).includes(key));
		assert.deepEqual(await run(t.env, 'set_provider_key', { provider: 'duffel', value: null }), { provider: 'duffel', set: false });
		assert.equal((await status()).set, false);
		assert.match((await q.runTool(t.env, 'duffel', input, { run: id })).grund, /nicht hinterlegt/);
	});
});
test('Jedes Werkzeug mit Schlüssel nennt die Seite, auf der man ihn bekommt', async () => {
	const t = makeEnv();
	for (const p of (await run(t.env, 'provider_status')).providers) {
		if (p.key.required) assert.match(p.key.url, /^https:\/\//, p.id);
		else assert.equal(p.key.url, null);
	}
});
test('Monatsdeckel und Monatslimit stoppen weitere Aufrufe', async () => {
	await priced(async () => {
		const t = fake();
		t.env.secret = () => 'wegwerfwert';
		const call = () => q.runTool(t.env, 'duffel', input, { run: id });
		assert.equal((await call()).kosten, 500);
		assert.equal((await call()).kosten, 500);
		assert.match((await call()).grund, /Monatsdeckel/);
		q.Q.duffel.monatslimit = 2;
		assert.match((await call()).grund, /Monatslimit/);
		assert.equal(t.requests.length, 2);
	});
});

test('429 wird einmal wiederholt und eine Pause endet von selbst', async () => {
	let t = fake(() => response(429, '3'));
	assert.equal((await t.call()).status, 'ok');
	assert.ok(t.slept.includes(3000));
	assert.equal(t.requests.length, 2);
	t = fake(() => response(429), () => response(429));
	assert.equal((await t.call()).status, 'uebersprungen');
	assert.match(t.store.entries.at(-1).summary, /Pause/);
	assert.equal((await t.call()).status, 'uebersprungen');
	assert.equal(t.requests.length, 2);
	t.advance(16 * 60000);
	assert.equal((await t.call()).status, 'ok');
	t = fake(() => response(429, '600'));
	assert.match((await t.call()).grund, /Pause/);
	assert.equal(t.requests.length, 1);
	assert.deepEqual(t.slept, []);
});

test('Serverfehler nutzen alten Cache, Bot-Schutz blockiert sofort', async () => {
	let t = fake(() => response(500), () => response(500));
	assert.equal((await t.call()).status, 'fehler');
	assert.equal(t.requests.length, 2);
	t = fake(good, () => response(500), () => response(500));
	await t.call();
	t.advance(8 * 86400000);
	assert.equal((await t.call()).veraltet, true);
	t = fake(() => response(403));
	await t.call();
	assert.ok((await t.store.states()).transitous.blockedAt);
	assert.equal(t.requests.length, 1);
});

test('Gesamtlauf berechnet weiterhin Budgets, wenn Transitous aus ist', async () => {
	const t = fake(), { event } = await week(t.env);
	const before = await t.store.list('option');
	await t.store.setProvider('transitous', false);
	const r = await run(t.env, 'run_event', { event });
	assert.equal(r.done, true);
	assert.equal(r.progress.length, 2);
	for (const g of r.progress) {
		assert.ok(g.steps.find(s => s.step === 'budget').ok);
		assert.equal(g.steps.find(s => s.step === 'hin.bahn').state, 'uebersprungen');
	}
	assert.deepEqual(await t.store.list('option'), before);
});

test('Laufkennung, Ereignisse, Details, Filter und Fortsetzung sind abrufbar', async () => {
	const t = fake(), { event, group } = await week(t.env);
	assert.deepEqual(await run(t.env, 'run_log', { run: id }), { events: [] });
	await assert.rejects(run(t.env, 'run_event', { event, run: 'falsch' }), e => e.status === 422);
	const r = await run(t.env, 'run_event', { event, group, run: id });
	assert.equal(r.run, id);
	assert.deepEqual(r.progress.map(g => g.group), [group]);
	const { events } = await run(t.env, 'run_log', { run: id });
	assert.ok(events.length > 2);
	assert.deepEqual(events.map(e => e.id), events.map(e => e.id).sort((a, b) => a - b));
	assert.deepEqual((await run(t.env, 'run_log', { run: id, after: events[0].id })).events, events.slice(1));
	assert.ok(!Object.hasOwn(events.at(-1), 'output'));
	const detail = await run(t.env, 'log_detail', { id: events.find(e => e.state === 'ok').id });
	assert.ok(Object.hasOwn(detail, 'input') && Object.hasOwn(detail, 'output'));
	assert.ok((await run(t.env, 'runs', { event })).some(item => item.run === id && item.events === events.length && item.costCents === 0));
	const calls = t.requests.length;
	await run(t.env, 'run_event', { event, only: 'formel' });
	assert.equal(t.requests.length, calls);
});

test('Einzelaufruf nimmt Beispiele und meldet fehlende Module und KI', async () => {
	const t = fake();
	const call = (provider, input) => run(t.env, 'provider_run', { provider, input, run: id });
	assert.equal((await call('transitous')).result.status, 'ok');
	await assert.rejects(call('transitous', {}), e => e.status === 422);
	assert.match((await call('regiojet')).result.grund, /ausgeschaltet/);
	assert.match((await call('db_vendo')).result.grund, /noch kein Modul/);
	assert.match((await call('ki_recherche')).result.grund, /nur auf Klick über die KI-Anbindung der Shell/);
});

test('Status zeigt Register, Überschreibung, Schlüsselstatus und Monatskosten', async () => {
	await priced(async () => {
		const t = fake(), { event } = await week(t.env);
		t.env.secret = () => 'wegwerfwert';
		await q.runTool(t.env, 'duffel', input, { run: id });
		await run(t.env, 'set_provider', { provider: 'duffel', enabled: false, event });
		const p = (await run(t.env, 'provider_status', { event })).providers.find(p => p.id === 'duffel');
		assert.deepEqual([p.category, p.legal, p.override, p.enabled, p.cost.monthCents], ['preis', 'offiziell', false, false, 500]);
		assert.deepEqual([p.key.required, p.key.set, p.key.source], [true, true, 'umgebung']);
	});
});

test('Werkzeugstatus liefert Nutzungshinweise, auch für ein geplantes Modul', async () => {
	const { providers } = await run(makeEnv().env, 'provider_status');
	for (const [id, muster] of [
		['duffel', /1\.500 Suchen/], ['serpapi_flights', /Rechtsschutz gilt im freien Plan nicht/],
		['regiojet', /partners@regiojet\.cz/], ['db_vendo', /untersagen automatisierte Abfragen/]
	]) assert.match(providers.find(p => p.id === id).usageNote, muster);
	assert.equal(providers.find(p => p.id === 'formel').usageNote, null);
});

test('Module kennen weder Ablaufsteuerung noch Registerzugriff, die Oberfläche liest neue Felder', () => {
	assert.equal(q.ask, undefined);
	for (const mod of Object.values(q.MODULE)) assert.doesNotMatch(mod.run.toString(), /runTool\(|MODULE\[/);
	assert.doesNotMatch(readFileSync('reiserouten-toolkit.html', 'utf8'), /p\.(stage|unofficial)\b/);
});

test('CLI übersetzt Argumente in die passende Aktion und prüft Pflichtfelder', async () => {
	const { parseArgs } = await import('../mcp/cli.mjs');
	assert.equal(parseArgs(['tool', 'list']).action, 'provider_status');
	const parsed = parseArgs(['tool', 'run', 'transitous', '--von', '52,13', '--nach', '50,10', '--datum', '2027-03-11', '--frisch']);
	assert.deepEqual(parsed, { action: 'provider_run', params: { provider: 'transitous', input, fresh: true } });
	assert.throws(() => parseArgs(['tool', 'run', 'transitous', '--von', '52,13']), /--nach/);
});

test('Flugabschätzung nutzt vorhandene Bahnoptionen auch bei ausgeschaltetem Transitous', async () => {
	const train = (day) => () => {
		const startTime = `${day}T12:00:00Z`, endTime = `${day}T14:00:00Z`;
		const leg = { mode: 'RAIL', startTime, endTime, from: { name: 'Start' }, to: { name: 'Ziel' } };
		return Response.json({ itineraries: [{ ...itinerary, startTime, endTime, legs: [leg] }] });
	};
	const t = fake(train('2027-03-11'), train('2027-03-13'));
	const { event, group } = await week(t.env);
	// Die Abschätzung in diesem Test braucht eine Strecke oberhalb der Erasmus-Fluggrenze.
	await run(t.env, 'upsert_event', { id: event, lat: 47.5, lon: 19.04, airports: ['BUD'], flightFromHours: 0 });
	const rail = await run(t.env, 'search_connections', { group, mode: 'bahn' });
	assert.equal(rail.options.filter(o => !o.violations.length).length, 2);
	await t.store.setProvider('transitous', false);

	const full = await run(t.env, 'run_event', { event, group });
	const steps = full.progress[0].steps;
	for (const dir of ['hin', 'rueck']) {
		assert.equal(steps.find(s => s.step === dir + '.bahn').state, 'uebersprungen');
		const flight = steps.find(s => s.step === dir + '.flug');
		assert.equal(flight.provider, 'formel');
		assert.equal(flight.state, 'ok');
		assert.doesNotMatch(flight.message, /Transitous ist ausgeschaltet/);
	}
	assert.equal(t.requests.length, 2);

	const limited = await run(t.env, 'run_event', { event, group, only: 'transitous' });
	assert.ok(!limited.progress[0].steps.some(s => s.step.endsWith('.flug')));
});

test('Cache-Treffer behalten den letzten Fehler, frische Erfolge leeren ihn', async () => {
	const serverError = () => response(500);
	const empty = () => Response.json({ itineraries: [] });
	const t = fake(good, serverError, serverError, empty, serverError, serverError, good);
	const other = { ...input, datum: '2027-03-12' };
	const lastError = async () => (await t.store.states()).transitous.lastError;
	assert.equal((await t.call()).status, 'ok');
	assert.equal((await t.call(other)).status, 'fehler');
	assert.match(await lastError(), /HTTP 500/);
	assert.equal((await t.call()).cache, true);
	assert.match(await lastError(), /HTTP 500/);
	assert.equal((await t.call(other)).status, 'leer');
	assert.equal(await lastError(), null);
	assert.equal((await t.call(other, { run: id, fresh: true })).status, 'fehler');
	assert.match(await lastError(), /HTTP 500/);
	assert.equal((await t.call(other, { run: id, fresh: true })).status, 'ok');
	assert.equal(await lastError(), null);
});

test('Die SQL-Funktion prüft optionale Ereigniskennungen und leert Fehler nur bei frischem Erfolg', () => {
	const sql = readFileSync('supabase/migrations/20261128100000_reise_werkzeuge.sql', 'utf8');
	const fn = sql.slice(sql.indexOf('function api.reise_tool_event('), sql.indexOf('function api.reise_tool_run_log('));
	for (const field of ['p_event', 'p_group']) {
		assert.ok(fn.includes(`(${field} is not null and ${field} !~ '^[A-Za-z0-9_.:-]{1,120}$')`), field);
	}
	assert.match(fn, /errcode = 'TK422'/);
	assert.match(fn, /elsif p_state in \('ok', 'leer'\) and not p_cached then\s+update app\.reise_provider_state set last_error = null/);
});
