/** Aufgezeichnete Antwortformen der Anbieter und ihre Verwendung im Toolkit. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { priceError } from '../supabase/functions/_shared/reise/modell.ts';
import { MODULE, Q, runTool } from '../supabase/functions/_shared/reise/quellen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const run = (env, name, params = {}) => TOOLS[name].run(env, params);
const fixture = name => JSON.parse(readFileSync(new URL(`./aufzeichnungen/${name}.json`, import.meta.url), 'utf8'));
const key = 'test-schluessel+/4711';
const from = { lat:50.04, lon:8.56, iata:'FRA' };
const to = { lat:38.77, lon:-9.13, iata:'LIS' };
const input = { von:from, nach:to, datum:'2027-03-11', personen:{ jugendliche:1, erwachsene:1 } };

async function simulated(id, reply, { secret = true, enable = true, base } = {}) {
	const calls = [];
	const t = makeEnv({
		secret: () => secret ? key : null,
		base: () => base ?? null,
		fetch: async (url, init) => {
			const address = new URL(url);
			calls.push({ address, ...init, headers:new Headers(init.headers), at:+t.env.now() });
			return reply(address, init);
		}
	});
	if (enable) await run(t.env, 'set_provider', { provider:id, enabled:true });
	const call = (arg = input, extra) => run(t.env, 'provider_run', { provider:id, input:arg, ...extra }).then(r => r.result);
	const clean = result => {
		const saved = JSON.stringify([result, t.store.entries, [...t.store.cache]]);
		assert.ok(!saved.includes(key));
		assert.ok(!saved.includes(encodeURIComponent(key)));
	};
	return { ...t, calls, call, clean };
}

test('openrouteservice routet Pkw und Bus per POST und nutzt den Cache unabhängig vom Datum', async () => {
	const data = fixture('ors-route');
	data.routes[0].summary.kommentar = key;
	const t = await simulated('ors_strasse', () => Response.json(data));
	const result = await t.call();
	assert.equal(result.status, 'ok');
	assert.deepEqual(result.daten, { km:321, fahrzeitMin:310, pausenMin:30, gesamtMin:340, grundlage:'route', hinweise:[] });
	assert.match(result.kurz, /321 km, 5 h 40 .*Route auf der Straße/);
	const pkw = t.calls[0];
	assert.equal(pkw.address.href, 'https://api.heigit.org/openrouteservice/v2/directions/driving-car');
	assert.equal(pkw.method, 'POST');
	assert.equal(pkw.redirect, 'manual');
	assert.equal(pkw.headers.get('authorization'), key);
	assert.equal(pkw.headers.get('content-type'), 'application/json');
	assert.match(pkw.headers.get('user-agent'), /test@example\.org/);
	const body = { coordinates:[[8.56,50.04],[-9.13,38.77]], instructions:false, geometry:false };
	assert.deepEqual(JSON.parse(pkw.body), body);
	assert.equal((await t.call({ ...input, datum:'2027-03-12', fahrzeug:'pkw' })).cache, true);
	assert.equal(t.calls.length, 1);
	const bus = await t.call({ ...input, fahrzeug:'reisebus' });
	assert.equal(bus.daten.pausenMin, 45);
	assert.match(t.calls[1].address.pathname, /driving-hgv$/);
	assert.deepEqual(JSON.parse(t.calls[1].body), { ...body, options:{ vehicle_type:'bus' } });
	t.clean(bus);
	const leer = await simulated('ors_strasse', () => Response.json({ routes:[{}] }));
	assert.match((await leer.call()).kurz, /keine Route gefunden/);
	assert.equal((await leer.call()).status, 'leer');
});

test('Duffel fragt Passagiere und lokale Flugzeiten ab, sortiert und kürzt die Angebote', async () => {
	const data = fixture('duffel-offers');
	data.data.offers[1].owner.name += ' ' + key;
	const t = await simulated('duffel', () => Response.json(data));
	const r = await t.call();
	const req = t.calls[0];
	assert.equal(req.address.href, 'https://api.duffel.com/air/offer_requests?return_offers=true&supplier_timeout=15000');
	assert.equal(req.method, 'POST');
	assert.equal(req.headers.get('authorization'), 'Bearer ' + key);
	assert.equal(req.headers.get('duffel-version'), 'v2');
	assert.equal(req.headers.get('accept'), 'application/json');
	assert.deepEqual(JSON.parse(req.body), { data:{ slices:[{ origin:'FRA', destination:'LIS', departure_date:input.datum }],
		passengers:[{ type:'adult' },{ type:'adult' }], cabin_class:'economy', max_connections:1 } });
	assert.equal(r.status, 'ok');
	assert.equal(r.daten.testmodus, false);
	assert.equal(r.daten.abgefragtePersonen, 2);
	assert.deepEqual(r.daten.angebote.map(a => a.betrag), [246.9,301,444,555,666]);
	assert.deepEqual(r.daten.angebote[0], { betrag:246.9, waehrung:'EUR', proPerson:123.45,
		airline:'British Airways [entfernt]', fluege:['BA 1234'], ab:'2027-03-11T08:30:00', an:'2027-03-11T11:15:00',
		umstiege:0, gueltigBis:'2026-11-27T10:30:00Z' });
	assert.match(r.kurz, /ab 123,45 EUR je Person.*direkt.*6 Angebote/);
	assert.equal(r.daten.angebote[1].umstiege, 1);
	assert.equal((await t.call({ ...input, von:{ ...from, lat:1 } })).cache, true);
	assert.equal(t.calls.length, 1);
	t.clean(r);
	const leer = await simulated('duffel', () => Response.json({ data:{ live_mode:false, offers:[] } }));
	const empty = await leer.call();
	assert.equal(empty.status, 'leer');
	assert.match(empty.kurz, /kein Flugangebot gefunden/);
	assert.equal(empty.daten.testmodus, true);
});

test('SerpApi fragt genau eine Person ab und gibt keine Schlüssel aus der URL oder Antwort weiter', async () => {
	const data = fixture('serpapi-flights');
	data.other_flights[0].flights[0].airline += ' ' + encodeURIComponent(key);
	const t = await simulated('serpapi_flights', () => Response.json(data));
	const r = await t.call();
	const req = t.calls[0];
	assert.equal(req.address.origin + req.address.pathname, 'https://serpapi.com/search');
	assert.equal(req.method ?? 'GET', 'GET');
	assert.deepEqual(Object.fromEntries(req.address.searchParams), { engine:'google_flights', type:'2',
		departure_id:'FRA', arrival_id:'LIS', outbound_date:input.datum, adults:'1', currency:'EUR', hl:'de', gl:'de', api_key:key });
	assert.equal(req.body, undefined);
	assert.equal(r.status, 'ok');
	assert.equal(r.daten.abgefragtePersonen, 1);
	assert.deepEqual(r.daten.angebote.map(a => a.betrag), [123,149,167,199,210]);
	assert.deepEqual(r.daten.angebote[0], { betrag:123, waehrung:'EUR', proPerson:123, airline:'TAP Air Portugal [entfernt]',
		fluege:['TP 140'], ab:'2027-03-11 08:30', an:'2027-03-11 10:15', umstiege:0, dauerMin:165 });
	assert.match(r.kurz, /ab 123,00 EUR je Person.*6 Angebote/);
	assert.equal((await t.call({ ...input, personen:{ jugendliche:15, erwachsene:2 } })).cache, true);
	assert.equal(t.calls.length, 1);
	t.clean(r);
	const leer = await simulated('serpapi_flights', () => Response.json({ error:"Google hasn't returned any results for this query." }));
	assert.equal((await leer.call()).status, 'leer');
	for (const status of [200,400]) {
		const fehler = await simulated('serpapi_flights', url => Response.json({ error:url + 'x'.repeat(250) }, { status }));
		const error = await fehler.call();
		assert.equal(error.status, 'fehler');
		assert.match(error.grund, /^SerpApi Flights: /);
		assert.ok(error.grund.length <= 'SerpApi Flights: '.length + 200);
		fehler.clean(error);
	}
});

test('AeroDataBox sortiert Ziele und fragt pro Abflughafen nur einmal ab', async () => {
	const data = fixture('aerodatabox-routes');
	data.routes[0].operators[1].name += ' ' + key;
	const t = await simulated('aerodatabox', () => Response.json(data), { base:'https://flugplan.example' });
	const r = await t.call();
	const req = t.calls[0];
	assert.equal(req.address.href, 'https://flugplan.example/airports/iata/FRA/stats/routes/daily');
	assert.equal(req.method ?? 'GET', 'GET');
	assert.equal(req.headers.get('x-rapidapi-key'), key);
	assert.equal(req.headers.get('x-rapidapi-host'), 'flugplan.example');
	assert.equal(req.body, undefined);
	assert.equal(r.status, 'ok');
	assert.deepEqual(r.daten, { flughafen:'FRA', ziele:[
		{ iata:'AMS', name:'Amsterdam', fluegeProTag:0.8, airlines:[] },
		{ iata:'LIS', name:'Lissabon', fluegeProTag:3.3, airlines:['TAP Air Portugal','Lufthansa [entfernt]','Condor','Eurowings','Azores Airlines'] }
	] });
	assert.equal(r.kurz, 'FRA: 2 Ziele im Flugplan der letzten 7 Tage');
	assert.equal((await t.call({ ...input, nach:{ ...to, iata:'AMS' }, datum:'2027-06-01' })).cache, true);
	assert.equal(t.calls.length, 1);
	t.clean(r);
	for (const reply of [() => new Response(null, { status:204 }), () => Response.json({ routes:[] })]) {
		const leer = await simulated('aerodatabox', reply);
		assert.equal((await leer.call()).status, 'leer');
	}
});

test('401 lehnt Schlüssel ab, 403 pausiert eine Stunde, 403 ohne Schlüssel blockiert', async () => {
	for (const status of [401,403]) {
		const t = await simulated('duffel', () => new Response(key, { status }));
		const r = await t.call();
		const state = (await t.store.states()).duffel;
		assert.equal(r.status, status === 401 ? 'fehler' : 'uebersprungen');
		assert.equal(r.grund, status === 401 ? 'Duffel: Der Schlüssel wurde abgelehnt (HTTP 401).'
			: 'Duffel: Zugriff abgelehnt (HTTP 403) – Schlüssel oder Kontingent prüfen.');
		assert.equal(state.blockedAt, null);
		assert.equal(state.pausedUntil ?? null, status === 401 ? null : '2026-11-27T11:00:00.000Z');
		t.clean(r);
	}
	const t = await simulated('transitous', () => new Response('Verboten', { status:403 }), { secret:false });
	assert.equal((await t.call()).status, 'fehler');
	assert.ok((await t.store.states()).transitous.blockedAt);
});

test('POST und GET teilen Ursprungssperre, Header und Mindestabstand im selben Modul', async () => {
	const module = MODULE.ors_strasse;
	const t = await simulated('ors_strasse', () => Response.json({}));
	try {
		MODULE.ors_strasse = { beispiel:input, async run(ctx) {
			await ctx.post('https://fremd.example/', {});
			assert.fail('Fremder Ursprung wurde aufgerufen');
		} };
		assert.match((await t.call()).grund, /ungültige Werkzeugadresse/);
		assert.equal(t.calls.length, 0);
		MODULE.ors_strasse = { beispiel:input, async run(ctx) {
			await Promise.all([ctx.post(ctx.basis, { test:true }, { headers:{ Accept:'application/vnd.test+json' } }),
				ctx.get(ctx.basis)]);
			return { daten:{}, leer:false, kurz:'ok' };
		} };
		assert.equal((await t.call()).status, 'ok');
		assert.equal(t.calls[0].headers.get('accept'), 'application/vnd.test+json');
		assert.equal(t.calls[1].at - t.calls[0].at, 1600);
	} finally {
		if (module) MODULE.ors_strasse = module;
		else delete MODULE.ors_strasse;
	}
});

test('Flugmodule finden den nächsten Flughafen und validieren explizite Flughafencodes', async () => {
	const t = await simulated('duffel', () => Response.json(fixture('duffel-offers')));
	for (const invalid of ['fra', 'FRAA', 123, 'FR\n', null, 'FRA\n']) {
		await assert.rejects(t.call({ ...input, von:{ ...from, iata:invalid } }), /Ungültiger Flughafencode/);
	}
	const ohneIata = { ...input, von:{ lat:50.04, lon:8.56 }, nach:{ lat:38.77, lon:-9.13 } };
	assert.equal((await t.call(ohneIata)).status, 'ok');
	assert.equal(JSON.parse(t.calls[0].body).data.slices[0].origin, 'FRA');
	assert.equal((await t.call()).cache, true);
	const r = await t.call({ ...input, von:{ lat:0, lon:0 } });
	assert.equal(r.status, 'leer');
	assert.match(r.kurz, /kein Flughafen im Umkreis von \d+ km/);
	assert.equal(t.calls.length, 1);
});

test('Die neuen Übersetzer verwenden nur den Kontext, und das Register zeigt ihre Beispiele', async () => {
	const providers = (await run(makeEnv().env, 'provider_status')).providers;
	for (const id of ['ors_strasse','duffel','serpapi_flights','aerodatabox']) {
		assert.doesNotMatch(MODULE[id].run.toString(), /\brunTool\b|\bMODULE\b|\bstore\b/);
		const example = providers.find(p => p.id === id).example;
		if (id === 'ors_strasse') {
			assert.deepEqual(example.von, { lat:52.52, lon:13.405, land:'DE' });
			assert.deepEqual(example.nach, { lat:53.55, lon:9.99 });
		} else {
			assert.equal(example.von.iata, 'FRA');
		}
	}
});

async function week(t, students = 1) {
	const { env } = t;
	const { id:event } = await run(env, 'upsert_event', { name:'Projektwoche', place:'Ziel',
		lat:to.lat, lon:to.lon, arrivalDate:'2027-03-11', departureDate:'2027-03-13' });
	const { groups:[row] } = await run(env, 'import_groups', { event, rows:[
		{ schule:'Schule', ort:'Start', land:'DE', lat:from.lat, lon:from.lon, schueler:students, begleitungen:1 }
	] });
	const group = t.store.docs.group.get(row.group);
	const base = { group:group.id, event, school:group.school, dir:'hin', mode:'flug', dep:null, arr:null,
		minutes:165, transfers:0, selected:false, rank:1, requestedDate:input.datum, date:'2027-03-04',
		substitute:true, needsExtraDay:false, estimated:true, agencies:[], hints:[], violations:[],
		source:{ name:'Formel', at:t.env.now().toISOString(), note:'Schätzung' },
		prices:[{ total:80, perPerson:40, currency:'EUR', status:'schaetzung', source:'Formel', at:t.env.now().toISOString() }],
		links:[{ label:'Buchen', url:'https://buchung.example/' }],
		legs:[{ kind:'flug', line:'FRA → LIS', agency:'', from:'Start', to:'Ziel', dep:null, arr:null }]
	};
	const add = async (id, fields = {}) => {
		await t.store.put('option', { ...base, ...fields, id });
		return id;
	};
	const option = await add('flug-hin');
	const fetchPrice = (source, id = option) => run(env, 'fetch_prices', { source, option:id });
	return { event, group:group.id, option, add, fetchPrice, saved:id => t.store.docs.option.get(id ?? option) };
}

test('Gesamtlauf übernimmt die Straßenroute und fällt ohne Schlüssel auf die Modelle zurück', async () => {
	for (const secret of [true,false]) {
		const t = await simulated('ors_strasse', () => Response.json(fixture('ors-route')), { secret });
		const { event, group } = await week(t);
		await run(t.env, 'set_provider', { provider:'transitous', enabled:false });
		await run(t.env, 'run_event', { event, group });
		const pkw = t.store.docs.group.get(group).road.pkw;
		assert.equal(pkw.basis, secret ? 'route' : 'schaetzung');
		assert.equal(pkw.source, secret ? 'openrouteservice' : 'Pkw-Modell');
		assert.equal(t.calls.length, secret ? 2 : 0);
	}
});

test('fetch_prices speichert einen gültigen EUR-Preis und ersetzt nur den Preis desselben Werkzeugs', async () => {
	const data = fixture('duffel-offers');
	const t = await simulated('duffel', () => Response.json(data));
	const w = await week(t);
	let r = await w.fetchPrice('duffel');
	assert.deepEqual(r.price, { perPerson:123.45, total:246.9, status:'abgefragt', currency:'EUR', source:'Duffel',
		at:r.result.stand, tool:'duffel', link:'https://buchung.example/', note:'British Airways · BA 1234 · direkt' });
	assert.equal(priceError(r.price), null);
	assert.equal(JSON.parse(t.calls[0].body).data.slices[0].departure_date, input.datum);
	data.data.offers[1].total_amount = '240';
	t.advance(13 * 3600000);
	r = await w.fetchPrice('duffel');
	assert.deepEqual(w.saved().prices.map(p => [p.tool, p.total]), [[undefined, 80], ['duffel',240]]);
	assert.equal(r.price.total, 240);
	assert.equal(r.effective.total, 240);
	const bahn = await w.add('bahn', { mode:'bahn' });
	for (const source of ['duffel','serpapi_flights','aerodatabox']) {
		await assert.rejects(w.fetchPrice(source, bahn), /liefert nur Flugpreise/);
	}
	assert.equal(t.calls.length, 2);
});

test('Duffel begrenzt eine Gruppe auf neun Abfragen und SerpApi rechnet von einer Person hoch', async () => {
	for (const [id, name, count, pp, total] of [
		['duffel','duffel-offers',9,27.43,301.73],
		['serpapi_flights','serpapi-flights',1,123,1353]
	]) {
		const t = await simulated(id, () => Response.json(fixture(name)));
		const w = await week(t, 10);
		const { price } = await w.fetchPrice(id);
		assert.deepEqual([price.status, price.perPerson, price.total], ['hochgerechnet',pp,total]);
		const hinweis = `Preis für ${count} ${count === 1 ? 'Person' : 'Personen'} abgefragt und auf 11 hochgerechnet; `
			+ 'Verfügbarkeit für die ganze Gruppe nicht geprüft';
		assert.ok(price.note.includes(hinweis));
		assert.equal(priceError(price), null);
		if (id === 'duffel') assert.equal(JSON.parse(t.calls[0].body).data.passengers.length, 9);
	}
});

test('Fremdwährung nutzt den heutigen EZB-Kurs, bei leerem Kurs entsteht ein Preis ohne Betrag', async () => {
	for (const hasRate of [true,false]) {
		const data = fixture('duffel-offers');
		data.data.offers = [data.data.offers[1]];
		Object.assign(data.data.offers[0], { total_amount:'534.94', total_currency:'RON' });
		const t = await simulated('duffel', url => Response.json(url.pathname.includes('EXR') ?
			(hasRate ? fixture('ezb-ron') : {}) : data));
		const w = await week(t);
		const { price } = await w.fetchPrice('duffel');
		assert.equal(t.calls[1].address.searchParams.get('endPeriod'), '2026-11-27');
		assert.deepEqual([price.status, price.perPerson, price.total], hasRate ? ['abgefragt',50,100] : ['nicht_verfuegbar',null,null]);
		if (hasRate) assert.match(price.note, /^umgerechnet aus 267,47 RON je Person zum EZB-Kurs vom 20\.11\.2026 · /);
		else assert.match(price.note, /EZB-Referenzkurs.*RON/);
		assert.equal(priceError(price), null);
		assert.deepEqual(w.saved().prices.at(-1), price);
	}
});

test('Duffel-Testmodus liefert keinen gespeicherten Flugpreis', async () => {
	const data = fixture('duffel-offers');
	const t = await simulated('duffel', () => Response.json(data));
	const w = await week(t);
	assert.equal((await w.fetchPrice('duffel')).price.status, 'abgefragt');
	data.data.live_mode = false;
	t.advance(13 * 3600000);
	const r = await w.fetchPrice('duffel');
	assert.match(r.result.kurz, /^TESTMODUS – keine echten Preise: /);
	assert.equal(r.price.status, 'nicht_verfuegbar');
	assert.equal(r.price.note, 'Duffel läuft im Testmodus – keine echten Preise.');
	assert.deepEqual(w.saved().prices.map(p => p.status), ['schaetzung']);
});

test('AeroDataBox speichert den Flugplanhinweis für vorhandene und fehlende Ziele ohne Preis', async () => {
	const t = await simulated('aerodatabox', () => Response.json(fixture('aerodatabox-routes')));
	const w = await week(t);
	const ohne = await w.add('flug-ohne', { legs:[{ ...w.saved().legs[0], line:'FRA → CDG' }] });
	for (const [id, text] of [
		[w.option,'Flugplan: Ø 3,3 Flüge am Tag (TAP Air Portugal, Lufthansa, Condor, Eurowings, Azores Airlines)'],
		[ohne,'Flugplan: keine Flüge FRA → CDG in den letzten 7 Tagen']
	]) {
		const r = await w.fetchPrice('aerodatabox', id);
		assert.equal(r.price.status, 'nicht_verfuegbar');
		assert.equal(r.price.note, `${text} · AeroDataBox, Stand 27.11.26`);
		assert.equal(w.saved(id).source.note, r.price.note);
		assert.deepEqual(w.saved(id).prices.map(p => p.status), ['schaetzung']);
	}
	assert.equal(t.calls.length, 1);
});

test('Flugwerkzeuge im Gesamtlauf brauchen eine Schule und melden nur machbare, aktuelle Flugoptionen', async () => {
	for (const id of ['duffel','serpapi_flights','aerodatabox']) {
		const name = { duffel:'duffel-offers', serpapi_flights:'serpapi-flights', aerodatabox:'aerodatabox-routes' }[id];
		const t = await simulated(id, () => Response.json(fixture(name)));
		const { event, group, add, saved } = await week(t);
		await add('flug-rueck', { dir:'rueck', requestedDate:'2027-03-13',
			legs:[{ ...saved().legs[0], line:'LIS → FRA' }] });
		await add('flug-alt', { stale:true });
		await add('flug-fehler', { violations:['zu spät'], selected:true });
		await add('bahn', { mode:'bahn' });
		await assert.rejects(run(t.env, 'run_event', { event, only:id }), /nur für eine einzelne Schule/);
		const r = await run(t.env, 'run_event', { event, only:id, group });
		assert.deepEqual(r.progress[0].steps.map(s => [s.step,s.provider,s.state,s.ok]), [
			['hin.flug',id,'ok',true], ['rueck.flug',id,'ok',true]
		]);
		assert.equal(t.calls.length, 2);
		assert.equal(saved('flug-alt').prices.length, 1);
	}
});

const prag = { lat:50.0864, lon:14.4412 };
const wien = { lat:48.1803, lon:16.4058 };
const berlin = { lat:52.492, lon:13.3218 };
const regioInput = { von:prag, nach:wien, datum:'2026-12-28' };

test('RegioJet fragt Regeltarif und Stadtkennungen ab und filtert Tag, Buchbarkeit und Verkehrsmittel', async () => {
	const data = fixture('regiojet-suche');
	data.routes.push({ ...data.routes[1], priceFrom:'0.01' });
	data.routes.reverse();
	const t = await simulated('regiojet', () => Response.json(data), { secret:false });
	const bahn = await t.call(regioInput);
	assert.equal(bahn.status, 'ok');
	const req = t.calls[0];
	assert.equal(req.method ?? 'GET', 'GET');
	assert.equal(req.address.origin + req.address.pathname, 'https://brn-ybus-pubapi.sa.cz/restapi/routes/search/simple');
	assert.deepEqual(Object.fromEntries(req.address.searchParams), {
		fromLocationId:'10202003', fromLocationType:'CITY', toLocationId:'10202052', toLocationType:'CITY',
		departureDate:'2026-12-28', tariffs:'REGULAR'
	});
	assert.deepEqual([req.headers.get('x-currency'), req.headers.get('x-lang'), req.headers.get('accept')],
		['EUR', 'de', 'application/json']);
	assert.match(req.headers.get('user-agent'), /test@example\.org/);
	assert.equal(req.redirect, 'manual');
	assert.equal(req.headers.get('authorization'), null);
	assert.deepEqual(bahn.daten, {
		von:{ id:10202003, name:'Prag' }, nach:{ id:10202052, name:'Wien' }, abgefragtePersonen:1, waehrung:'EUR',
		verbindungen:[
			{ ab:'2026-12-28T06:05:00.000+01:00', an:'2026-12-28T10:22:00.000+01:00',
				preisAb:26.9, preisBis:50.9, umstiege:0, freiePlaetze:191, fahrzeuge:['TRAIN'] },
			{ ab:'2026-12-28T11:05:00.000+01:00', an:'2026-12-28T16:50:00.000+01:00',
				preisAb:23.8, preisBis:25.9, umstiege:1, freiePlaetze:56, fahrzeuge:['TRAIN','BUS'] }
		]
	});
	assert.equal(bahn.kurz, '2 Verbindungen Prag → Wien, ab 23,80 € je Person');
	assert.equal((await t.call({ ...regioInput, verkehrsmittel:'bahn', personen:{ jugendliche:12, erwachsene:3 }, zeit:'09:00' })).cache, true);
	const bus = await t.call({ ...regioInput, von:berlin, verkehrsmittel:'fernbus' });
	assert.deepEqual(bus.daten.von, { id:10202072, name:'Berlin' });
	assert.deepEqual(bus.daten.verbindungen.map(v => v.preisAb), [11.9,28]);
	assert.equal(t.calls[1].address.searchParams.get('fromLocationId'), '10202072');
	assert.equal(t.calls.length, 2);
});

test('RegioJet verbraucht ohne passenden Ort oder für Flug kein Tageslimit', async () => {
	const t = await simulated('regiojet', () => assert.fail('Keine Netzabfrage erwartet'), { secret:false });
	for (const [eingabe, kurz] of [
		[{ ...regioInput, von:berlin }, 'RegioJet fährt den Start nicht an (keine Haltestelle im Umkreis von 30 km)'],
		[{ ...regioInput, nach:{ lat:0, lon:0 } }, 'RegioJet fährt das Ziel nicht an (keine Haltestelle im Umkreis von 30 km)'],
		[{ ...regioInput, verkehrsmittel:'flug' }, 'RegioJet kennt keine Flüge']
	]) {
		const r = await t.call(eingabe);
		assert.equal(r.status, 'leer');
		assert.equal(r.kurz, kurz);
	}
	const { providers } = await run(t.env, 'provider_status');
	assert.equal(providers.find(p => p.id === 'regiojet').limit.usedToday, 0);
	assert.equal(t.calls.length, 0);
});

test('RegioJet begrenzt die Trefferliste, meldet einen leeren Tag und blockiert bei 403', async () => {
	const data = fixture('regiojet-suche');
	const train = data.routes.find(r => r.departureTime.startsWith(regioInput.datum) && r.vehicleTypes[0] === 'TRAIN');
	const t = await simulated('regiojet', () => Response.json({ routes:Array.from({ length:21 }, () => train) }), { secret:false });
	assert.equal((await t.call(regioInput)).daten.verbindungen.length, 20);
	const empty = await t.call({ ...regioInput, datum:'2026-12-30' });
	assert.equal(empty.status, 'leer');
	assert.equal(empty.kurz, 'keine buchbare Verbindung Prag → Wien am 30.12.2026');
	const sperre = await simulated('regiojet', () => new Response('Verboten', { status:403 }), { secret:false });
	assert.equal((await sperre.call(regioInput)).status, 'fehler');
	assert.equal((await sperre.store.states()).regiojet.reason, 'HTTP 403');
	assert.equal((await sperre.call(regioInput)).status, 'uebersprungen');
	assert.equal(sperre.calls.length, 1);
});

async function regioWoche(t, students = 0) {
	const w = await week(t, students);
	const option = w.saved();
	const school = t.store.docs.school.get(option.school);
	const event = t.store.docs.event.get(w.event);
	// Die gespeicherten Bahnhöfe sollen Vorrang vor den Ortskoordinaten haben.
	school.station = { ...prag, name:'Prag Hbf', id:'prag' };
	event.station = { ...wien, name:'Wien Hbf', id:'wien' };
	await t.store.put('school', school);
	await t.store.put('event', event);
	const add = (id, fields = {}) => w.add(id, {
		mode:'bahn', estimated:false, substitute:false, requestedDate:regioInput.datum, date:regioInput.datum,
		dep:'2026-12-28T05:15:00Z', arr:'2026-12-28T09:22:00Z', legs:[], ...fields
	});
	return { ...w, add };
}

test('RegioJet-Preis passt zur Abfahrt, sonst zählt der günstigste Tagespreis', async () => {
	const t = await simulated('regiojet', () => Response.json(fixture('regiojet-suche')), { secret:false });
	const w = await regioWoche(t);
	const passend = await w.add('bahn-passend');
	const unpassend = await w.add('bahn-unpassend', { dep:'2026-12-28T05:16:00Z' });
	const andererTag = await w.add('bahn-ausweichtag', { dep:'2026-12-29T05:05:00Z', substitute:true, date:'2026-12-29' });
	const leer = await w.add('bahn-leer', { requestedDate:'2026-12-30' });
	const result = await w.fetchPrice('regiojet', passend);
	assert.deepEqual(result.price, {
		status:'abgefragt', perPerson:26.9, total:26.9, currency:'EUR', source:'RegioJet', tool:'regiojet',
		at:result.result.stand, link:'https://buchung.example/',
		note:'Ab-Preis für 1 Person (Tarif REGULAR); Abfahrt 06:05, 191 freie Plätze; Gruppen- und Schülertarife nicht berücksichtigt'
	});
	assert.equal(priceError(result.price), null);
	for (const id of [unpassend,andererTag]) assert.equal((await w.fetchPrice('regiojet', id)).price.perPerson, 23.8);
	assert.equal(t.calls[0].address.searchParams.get('departureDate'), regioInput.datum);
	assert.equal(t.calls[0].address.searchParams.get('fromLocationId'), '10202003');
	const blank = await w.fetchPrice('regiojet', leer);
	assert.equal(blank.price.status, 'nicht_verfuegbar');
	assert.equal(blank.price.note, blank.result.kurz);
	assert.equal(w.saved(leer).prices.length, 1);
	await assert.rejects(w.fetchPrice('regiojet'), /RegioJet liefert nur Bahn- und Fernbuspreise/);
});

test('RegioJet rechnet den Preis hoch, nennt zu wenige Plätze und ersetzt nur seinen Preis', async () => {
	const data = fixture('regiojet-suche');
	const route = data.routes.find(r => r.departureTime.includes('T23:00') && r.bookable);
	const t = await simulated('regiojet', () => Response.json(data), { secret:false });
	const w = await regioWoche(t, 12);
	const id = await w.add('bus', { mode:'fernbus', dep:'2026-12-28T22:00:00Z' });
	const r = await w.fetchPrice('regiojet', id);
	assert.deepEqual([r.price.status, r.price.perPerson, r.price.total], ['hochgerechnet',28,364]);
	assert.equal(r.price.note, 'nur 11 freie Plätze · Ab-Preis für 1 Person (Tarif REGULAR) auf 13 hochgerechnet; '
		+ 'Abfahrt 23:00, 11 freie Plätze; Gruppen- und Schülertarife nicht berücksichtigt');
	assert.equal(priceError(r.price), null);
	route.priceFrom = 30;
	t.advance(13 * 3600000);
	await w.fetchPrice('regiojet', id);
	assert.deepEqual(w.saved(id).prices.map(p => [p.tool, p.total]), [[undefined,80],['regiojet',390]]);
});

test('Gesamtlauf mit RegioJet braucht eine Schule und prüft nur aktuelle machbare Bahn- und Busoptionen', async () => {
	const t = await simulated('regiojet', () => Response.json(fixture('regiojet-suche')), { secret:false });
	const w = await regioWoche(t);
	await w.add('bahn-hin');
	await w.add('bus-rueck', { mode:'fernbus', dir:'rueck' });
	await w.add('bahn-alt', { stale:true });
	await w.add('bus-geschaetzt', { mode:'fernbus', estimated:true });
	await w.add('bahn-verstoss', { violations:['zu spät'], selected:true });
	await assert.rejects(run(t.env, 'run_event', { event:w.event, only:'regiojet' }), /nur für eine einzelne Schule/);
	const r = await run(t.env, 'run_event', { event:w.event, group:w.group, only:'regiojet' });
	assert.deepEqual(r.progress[0].steps.map(s => [s.step,s.provider,s.state,s.ok]),
		[['hin.bahn','regiojet','ok',true], ['rueck.fernbus','regiojet','ok',true]]);
	assert.equal(t.calls.length, 2);
	assert.equal(t.calls[1].address.searchParams.get('fromLocationId'), '10202052');
	assert.equal(t.calls[1].address.searchParams.get('toLocationId'), '10202003');
});
