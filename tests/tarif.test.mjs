/** Preistabelle, Ticketverteilung und Tarifpreis im Werkzeuglauf ohne Netz. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { bestPrice } from '../supabase/functions/_shared/reise/modell.ts';
import { runTool } from '../supabase/functions/_shared/reise/quellen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const tarif = async input => (await import('../supabase/functions/_shared/reise/tarif.ts')).tarif(input);
const run = (env, action, params) => TOOLS[action].run(env, params);

function ride({ from = '05315', to = from, day = '2026-12-08', clock = '10:00', personen = 7, product = 'REGIONAL_RAIL' } = {}) {
	return {
		reisetag: day, ab: `${day}T${clock}:00+01:00`, an: `${day}T12:00:00+01:00`, personen,
		abschnitte: [{ produkt: product, vonHalt: ` feed_de:${from}:322`, nachHalt: `de:${to}:341`, zeitzone: 'Europe/Berlin' }]
	};
}

test('Die Preistabelle enthält alle 13 Tickets, Quellen und versionierten Preise', () => {
	const table = JSON.parse(readFileSync('supabase/functions/_shared/reise/config/tarife_nahverkehr.json', 'utf8'));
	assert.equal(table.version, 1);
	assert.equal(table.abgerufen_am, '2026-11-28');
	assert.deepEqual(table.tickets.map(t => t.id).sort(), ['qdl', 'bw', 'by', 'bb', 'he', 'mv-mo-do', 'mv-fr-so', 'ni', 'nw-5', 'nw-1', 'rp', 'sn', 'sh'].sort());
	for (const t of table.tickets) {
		for (const field of ['id', 'name', 'familie', 'laender', 'max', 'werktags_ab', 'preise', 'stand', 'quelle']) {
			assert.ok(Object.hasOwn(t, field), t.id + '.' + field);
		}
		assert.equal(new URL(t.quelle).protocol, 'https:');
		assert.deepEqual(t.preise.map(p => p.ab ?? ''), t.preise.map(p => p.ab ?? '').sort());
	}
	const tickets = Object.fromEntries(table.tickets.map(t => [t.id, t]));
	assert.deepEqual(tickets.qdl.preise[0], { ab: null, erste:51, weitere:12 });
	assert.equal(tickets.qdl.ungeprueft, 'Preis zum Fahrplanwechsel 13.12.2026 am 28.11.2026 noch nicht veröffentlicht');
	assert.deepEqual(tickets.ni.preise[1], { ab:'2026-12-13', erste:31, weitere:9 });
	assert.equal(tickets['nw-5'].preise[0].erste, 59.8);
	assert.equal(tickets.he.preise[0].erste, 43.5);
});

test('Der Tarif kombiniert Tickets innerhalb einer Familie möglichst günstig', async () => {
	for (const [input, ticket, tickets, total] of [
		[ride({ from:'09162', to:'05315', personen:9 }), 'qdl', 2, 186],
		[ride({ personen:6 }), 'nw-5', 2, 99.6],
		[ride({ personen:7 }), 'nw-5', 2, 119.6],
		[ride({ from:'14612', to:'16051', personen:5 }), 'sn', 1, 67]
	]) {
		const r = await tarif(input);
		assert.deepEqual([r.ok, r.ticket, r.tickets, r.gesamt], [true, ticket, tickets, total]);
		assert.equal(r.proPerson, Math.round(total * 100 / input.personen) / 100);
	}
});

test('Niedersachsen nutzt den Preisstand am gewünschten Reisetag und MV unterscheidet Wochentage', async () => {
	for (const [day, from, ticket, total, priceFrom] of [
		['2026-12-12', '03241', 'ni', 37, null], ['2026-12-13', '03241', 'ni', 40, '2026-12-13'],
		['2026-12-08', '13003', 'mv-mo-do', 30, null], ['2026-12-12', '13003', 'mv-fr-so', 33, null]
	]) {
		const r = await tarif(ride({ from, day, personen:2 }));
		assert.deepEqual([r.ok, r.ticket, r.gesamt, r.preisAb], [true, ticket, total, priceFrom]);
	}
});

test('Fernverkehr, unbekannte Produkte, Halte oder unzulässige Zeiten ergeben keinen Tarif', async () => {
	assert.deepEqual(await tarif(ride({ product:'LONG_DISTANCE' })), { ok:false, grund:'nicht nur Nahverkehr' });
	const unknown = ride();
	delete unknown.abschnitte[0].produkt;
	assert.deepEqual(await tarif(unknown), { ok:false, grund:'Verkehrsmittel eines Abschnitts unbekannt' });
	assert.deepEqual(await tarif(ride({ from:'99999' })), { ok:false, grund:'Bundesland eines Halts nicht erkennbar' });
	const noCountry = ride();
	noCountry.abschnitte[0].vonHalt = 'at:12345:52';
	assert.deepEqual(await tarif(noCountry), { ok:false, grund:'Bundesland eines Halts nicht erkennbar' });
	assert.deepEqual(await tarif(ride({ from:'09162', clock:'07:12' })), { ok:false, grund:'Abfahrt 07:12 liegt vor 09:00 Uhr (werktags)' });
	assert.equal((await tarif(ride({ from:'09162', clock:'07:12', day:'2026-12-12' }))).ok, true);
	assert.equal((await tarif(ride({ from:'03241', clock:'07:12' }))).ticket, 'ni');
	assert.deepEqual(await tarif({ ...ride(), an:'2026-12-09T03:01:00+01:00' }), { ok:false, grund:'Ankunft nach 03:00 Uhr des Folgetags' });
});

test('Das Bayern-Ticket schlägt Quer-durchs-Land auf einer reinen Bayern-Strecke', async () => {
	const result = await tarif(ride({ from:'09162', to:'09564', personen:5 }));
	assert.equal(result.ticket, 'by');
	assert.equal(result.gesamt, 74);
});

function toolInput(withRide = true) {
	const { reisetag, personen, ...verbindung } = ride();
	return { von:{ lat:50.9, lon:6.9 }, nach:{ lat:51.2, lon:6.8 }, datum:reisetag,
		personen:{ jugendliche:personen, erwachsene:0 }, ...(withRide ? { verbindung } : {}) };
}

async function setup() {
	const query = [];
	const product = 'REGIONAL_RAIL';
	const { env, store } = makeEnv({ fetch: async url => {
		query.push(String(url));
		const startTime = '2027-03-11T09:00:00Z', endTime = '2027-03-11T10:00:00Z';
		const from = { name:'Köln', stopId:'de:05315:77' }, to = { name:'Düsseldorf', stopId:'de:05111:88' };
		return Response.json({ itineraries: [{ startTime, endTime, duration:3600, transfers:0,
			legs:[{ mode:product, startTime, endTime, from, to, displayName:product }] }] });
	} });
	const { id: event } = await run(env, 'upsert_event', {
		name:'Woche', place:'Düsseldorf', lat:51.2, lon:6.8, arrivalDate:'2027-03-11', departureDate:'2027-03-13'
	});
	const { groups: [row] } = await run(env, 'import_groups', { event, rows: [{
		schule:'Schule', ort:'Köln', land:'DE', lat:50.9, lon:6.9, schueler:6, begleitungen:1
	}] });
	const group = row.group;
	return { env, store, event, group, query,
		search: () => run(env, 'search_connections', { group, dir:'hin', mode:'bahn' }) };
}

test('Das Werkzeug nimmt Verbindungen entgegen und kann ohne Auswirkungen auf die Schätzung abgeschaltet werden', async () => {
	const t = await setup();
	const bad = toolInput();
	bad.verbindung.abschnitte = Array.from({ length:41 }, () => bad.verbindung.abschnitte[0]);
	await assert.rejects(runTool(t.env, 'tarifregel', bad), error => error.status === 422);
	const r = await runTool(t.env, 'tarifregel', toolInput());
	assert.equal(r.status, 'ok');
	assert.equal(r.daten.gesamt, 119.6);
	assert.equal((await runTool(t.env, 'tarifregel', toolInput(false))).kurz, 'Tarifregel braucht eine Verbindung');
	await t.store.setProvider('tarifregel', false);
	assert.equal((await runTool(t.env, 'tarifregel', toolInput())).status, 'uebersprungen');
	const { options } = await t.search();
	assert.deepEqual(options[0].prices.map(p => p.status), ['schaetzung']);
	assert.equal(t.query.length, 1);
});

test('Die Suche ergänzt einen Tarifpreis mit Nachweis und entfernt ihn, sobald die Fahrt nicht mehr passt', async () => {
	const t = await setup();
	const { options: [o] } = await t.search();
	const p = o.prices.find(p => p.status === 'tarif');
	assert.equal(p.tool, 'tarifregel');
	assert.match(p.source, /^Tarifregel: 24hTicket NRW 5 Personen$/);
	assert.match(p.link, /^https:\/\//);
	assert.match(p.note, /2 Ticket\(s\) für 7 Personen.*Preisstand/);
	const ki = { status:'ki', total:10 }, manual = { status:'manuell', total:1000 };
	assert.equal(bestPrice({ prices:[ki, ...o.prices] }).status, 'tarif');
	assert.equal(bestPrice({ prices:[manual, ...o.prices] }).status, 'manuell');
	const refreshed = await run(t.env, 'fetch_prices', { option:o.id, source:'tarifregel' });
	assert.equal(refreshed.price.status, 'tarif');
	const calls = t.query.length;
	const option = (await t.store.list('option'))[0];
	option.legs[0].product = 'LONG_DISTANCE';
	await t.store.put('option', option);
	const result = await run(t.env, 'run_event', { event:t.event, group:t.group, only:'tarifregel' });
	assert.match(result.progress[0].steps.find(s => s.step === 'tarif.hin').message, /nicht anwendbar \(nicht nur Nahverkehr\)/);
	assert.deepEqual((await t.store.list('option'))[0].prices.map(p => p.status), ['schaetzung']);
	assert.equal(t.query.length, calls);
});

test('Alle sieben Preisstatus haben dieselbe feste Vorrangfolge', () => {
	const order = ['manuell', 'abgefragt', 'hochgerechnet', 'beleg', 'tarif', 'ki', 'schaetzung'];
	for (let i = 0; i < order.length; i++) {
		const prices = order.slice(i).map((status, total) => ({ status, total:total + 1 })).reverse();
		assert.equal(bestPrice({ prices }).status, order[i]);
	}
});

test('Die Oberfläche kennt Beleg- und Tarifpreis samt Kürzeln und Rangfolge', () => {
	const html = readFileSync('reiserouten-toolkit.html', 'utf8');
	assert.match(html, /const STATUS\s*=[^\n]*beleg[^\n]*tarif/);
	assert.match(html, /const SHORT_STATUS\s*=[^\n]*beleg:\s*"B"[^\n]*tarif:\s*"T"/);
	assert.match(html, /const PRIO\s*=[^\n]*"hochgerechnet", "beleg", "tarif", "ki", "schaetzung"/);
});
