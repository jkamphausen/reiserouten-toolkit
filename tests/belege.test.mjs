/** Belege, Preisstatistik und Währungsumrechnung mit aufgezeichneter EZB-Antwort. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { validate, bestPrice } from '../supabase/functions/_shared/reise/modell.ts';
import * as calc from '../supabase/functions/_shared/reise/rechnen.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { runTool } from '../supabase/functions/_shared/reise/quellen.ts';
import { makeEnv } from './helfer.mjs';

const logic = () => import('../supabase/functions/_shared/reise/belege.ts');
const at = '2026-11-28T10:00:00Z';
const hash = 'a'.repeat(64);
const beleg = { id:'bl-1', sha256:hash, art:'pdf', typ:'ticket', bezeichnung:'Beleg 1', seiten:1, eingang:at,
	summe:100, waehrung:'EUR', status:'fertig' };
const school = { lat:52, lon:13, land:'DE' };
const ziel = { lat:50, lon:10, name:'Ziel' };
const base = {
	id:'bp-1', beleg:beleg.id, seite:1, school:'sc-1', event:'ev-1', ziel,
	dir:'hin', mode:'bahn', von:'Start', nach:'Ziel', betrag:100, waehrung:'EUR', kurs:null, kursDatum:null, kursQuelle:null,
	betragEur:100, jugendliche:3, erwachsene:1, proPersonEur:25, km:300, tarif:'Sparpreis', gruppentarif:false,
	buchungsdatum:'2026-11-22', reisedatum:'2026-12-08', vorlaufTage:16, buchungHash:null, herkunft:'hand', felder:{},
	hinweise:[], geprueft:true, notiz:'', at
};
const run = (env, name, params = {}) => TOOLS[name].run(env, params);
const payload = (extra = {}) => ({
	beleg:beleg.id, school:base.school, event:base.event, dir:'hin', mode:'bahn', von:'Start', nach:'Ziel',
	betrag:base.betrag, waehrung:base.waehrung, jugendliche:3, erwachsene:1,
	buchungsdatum:base.buchungsdatum, reisedatum:base.reisedatum, ...extra
});
const ecb = readFileSync(new URL('./aufzeichnungen/ezb-ron.json', import.meta.url), 'utf8');

test('Beleg und Preis lehnen Zusatzfelder, unzulässige Hashes und unvollständige Freigaben ab', () => {
	assert.equal(validate('beleg', beleg), null);
	assert.equal(validate('belegpreis', base), null);
	for (const [kind, element] of [['beleg', beleg], ['belegpreis', base]]) {
		assert.ok(validate(kind, { ...element, name:'Person' }));
	}
	assert.ok(validate('beleg', { ...beleg, sha256:'A'.repeat(64) }));
	assert.ok(validate('belegpreis', { ...base, buchungHash:'kurz' }));
	assert.ok(validate('belegpreis', { ...base, school:null }));
	assert.ok(validate('belegpreis', { ...base, ziel:{ ...ziel, name:'Ziel', filename:'test.pdf' } }));
});

test('Euro, Fremdwährung, Richtungen, Luftlinie und Vorlauf werden abgeleitet', async () => {
	const { rechneBelegpreis } = await logic();
	const ctx = { school, ziel, kurs: null };
	const eur = rechneBelegpreis(base, ctx);
	assert.equal(eur.betragEur, 100);
	assert.equal(eur.proPersonEur, 25);
	assert.equal(eur.vorlaufTage, 16);
	assert.equal(eur.km, calc.haversine(school, ziel));
	const ron = rechneBelegpreis({ ...base, waehrung:'RON', betrag:534.93, dir:'beide' }, { ...ctx, kurs:5.3493 });
	assert.ok(Math.abs(ron.betragEur - 100) < 0.00001);
	assert.equal(ron.proPersonEur, 12.5);
	assert.equal(rechneBelegpreis({ ...base, buchungsdatum:null }, ctx).vorlaufTage, null);
});

test('Plausibilitätsprüfung nennt jede Abweichung und lässt saubere Preise ohne Hinweis', async () => {
	const { pruefeBelegpreis } = await logic();
	const check = (price, receipt = beleg, alle = [price]) => pruefeBelegpreis(price, { beleg:receipt, alleDesBelegs:alle });
	assert.deepEqual(check(base), []);
	assert.deepEqual(check({ ...base, reisedatum:'2026-11-21' }), ['Reisedatum liegt vor dem Buchungsdatum']);
	assert.match(check({ ...base, betrag:95 })[0], /^Teilbeträge .* ergeben nicht die Summe des Belegs/);
	assert.match(check({ ...base, proPersonEur:500 })[0], /^Preis je km außerhalb/);
	assert.deepEqual(check({ ...base, waehrung:'RON', kurs:null }), ['Kurs fehlt']);
	assert.deepEqual(check({ ...base, felder:{ betrag:{ fundstelle:'Seite 1', konfidenz:0.62 } } }), ['Feld betrag unter der Konfidenzschwelle (0,62)']);
});

const fares = values => values.map((proPersonEur, i) => ({ ...base, id:`bp-${i}`, schule:school, proPersonEur, reisedatum:`${2023 + i % 3}-09-05` }));
const route = { von:school, nach:ziel, land:'DE', mode:'bahn', km:300 };

test('Relation zählt in beiden Richtungen und nutzt Typ-7-Quartile', async () => {
	const { belegStatistik } = await logic();
	const data = fares([30, 50, 55, 70, 95]);
	data[2].dir = 'rueck';
	const result = belegStatistik(data, route);
	assert.deepEqual(result, { ebene:'relation', median:55, p25:50, p75:70, anzahl:5, aeltestesJahr:2023, ausreisser:[] });
	assert.equal(belegStatistik(data.slice(0, 4), route), null);
});

test('Landesstatistik ist der Rückfall, ungeprüfte Preise und Ausreißer zählen nicht', async () => {
	const { belegStatistik } = await logic();
	const data = fares([30, 60, 90, 120, 600]);
	data[4].schule = { lat:48, lon:11, land:'DE' };
	const land = belegStatistik(data, { ...route, km:600 });
	assert.equal(land.ebene, 'land');
	assert.equal(land.satzJeKm, 0.25);
	assert.deepEqual([land.median, land.p25, land.p75, land.anzahl], [150, 105, 195, 4]);
	assert.deepEqual(land.ausreisser, ['bp-4']);
	data[3].geprueft = false;
	assert.equal(belegStatistik(data, route), null);
});

test('EZB liefert den letzten verfügbaren Kurs, behandelt 200 ohne Körper und respektiert den Schalter', async () => {
	const requests = [];
	const { env, store } = makeEnv({ fetch: async url => {
		requests.push(new URL(url));
		return requests.length === 1 ? new Response(ecb, { headers:{ 'Content-Type':'application/json' } }) : new Response(null);
	} });
	const input = { von:{ lat:0, lon:0 }, nach:{ lat:0, lon:0 }, waehrung:'RON', datum:'2026-11-22' };
	const result = await runTool(env, 'ezb_kurs', input);
	assert.deepEqual(result.daten, { waehrung:'RON', kurs:5.3493, kursDatum:'2026-11-20' });
	assert.equal(requests[0].pathname, '/service/data/EXR/D.RON.EUR.SP00.A');
	assert.equal(requests[0].searchParams.get('startPeriod'), '2026-11-12');
	assert.equal((await runTool(env, 'ezb_kurs', { ...input, datum:'2026-11-29' })).status, 'leer');
	assert.equal((await runTool(env, 'ezb_kurs', { ...input, waehrung:'EUR' })).kurz, 'Euro braucht keinen Kurs');
	await store.setProvider('ezb_kurs', false);
	assert.equal((await runTool(env, 'ezb_kurs', input)).status, 'uebersprungen');
	assert.equal(requests.length, 2);
});

async function setup() {
	const urls = [];
	const t = makeEnv({ fetch: async url => {
		const u = new URL(url);
		urls.push(u.href);
		assert.equal(u.hostname, 'data-api.ecb.europa.eu');
		return new Response(ecb, { headers:{ 'Content-Type':'application/json' } });
	} });
	const { id:event } = await run(t.env, 'upsert_event', {
		id:'ev-1', name:'Woche', place:'Ziel', lat:50, lon:10, arrivalDate:'2027-03-10', departureDate:'2027-03-15'
	});
	const result = await run(t.env, 'import_groups', { event, rows:[{ schule:'Schule', ort:'Start', land:'DE', lat:52, lon:13, schueler:3, begleitungen:1 }] });
	const { group, school } = result.groups[0];
	const sha256 = await t.files.hochladen('%PDF-1.7\n');
	const add = () => run(t.env, 'receipt_add', { sha256, art:'pdf', bezeichnung:'Tickets' });
	return { ...t, urls, event, group, school, add };
}

test('Belegaktionen erkennen Hashes und Buchungsdubletten, ohne die Buchungsnummer zu speichern', async () => {
	const t = await setup(), first = await t.add();
	assert.equal(first.duplicate, false);
	assert.equal((await t.add()).duplicate, true);
	const bookingNumber = 'BUCH 4711 AB';
	const runId = 'd1e5a836-f43a-4ab0-a116-6ef005e36701';
	const put = extra => run(t.env, 'fare_put', {
		fare:payload({ beleg:first.beleg.id, school:t.school, waehrung:'RON', betrag:534.93, geprueft:true }), bookingNumber, run:runId, ...extra
	});
	const { fare, run: gespeicherterLauf } = await put();
	assert.equal(gespeicherterLauf, runId);
	assert.equal(fare.proPersonEur, 25);
	assert.equal(fare.kursDatum, '2026-11-20');
	assert.equal(fare.vorlaufTage, 16);
	assert.match(fare.buchungHash, /^[a-f0-9]{64}$/);
	assert.equal(t.urls.length, 1);
	await assert.rejects(put(), e => e.status === 409 && /Mögliche Dublette/.test(e.message));
	const bestaetigt = await put({ allowDuplicate:true });
	assert.notEqual(bestaetigt.fare.id, fare.id);
	await run(t.env, 'fare_delete', { fare:bestaetigt.fare.id });
	assert.equal((await run(t.env, 'receipts')).belege[0].status, 'fertig');
	await t.store.setProvider('ezb_kurs', false);
	const offen = await run(t.env, 'fare_put', { fare:{ id:fare.id, waehrung:'USD', geprueft:false } });
	assert.equal(offen.fare.betragEur, null);
	assert.ok(offen.fare.hinweise.includes('Kurs fehlt'));
	const { beleg: geaendert } = await run(t.env, 'receipt_update', { beleg:first.beleg.id, bezeichnung:'Fahrkarten' });
	assert.equal(geaendert.status, 'pruefen');
	assert.equal(geaendert.bezeichnung, 'Fahrkarten');
	const persisted = JSON.stringify([(await run(t.env, 'receipts')), t.store.entries, [...t.store.cache.values()]]);
	assert.ok(!persisted.includes(bookingNumber) && !persisted.includes('BUCH4711AB'));
	assert.ok(t.store.entries.some(e => e.provider === 'belege_historie' && e.job.endsWith(': Plausibilität') && e.state === 'ok' && e.ms >= 0));
	await run(t.env, 'receipt_delete', { beleg:first.beleg.id });
	assert.deepEqual(await run(t.env, 'receipts'), { belege:[], preise:[], pruefliste:[], limits:{ bytes:11534336 } });
});

test('Tabellenimport übernimmt gültige Zeilen, ordnet zu und verwirft die fehlerhafte Zeile', async () => {
	const t = await setup(), { beleg } = await t.add();
	const csv = [
		'schule;ziel;richtung;verkehrsmittel;betrag;jugendliche;erwachsene;reisedatum;buchungsnummer',
		'Schule;Ziel;hin;bahn;24,50;3;1;08.12.2026;TAB-11',
		'Schule;Ziel;rueck;bahn;kaputt;3;1;2026-12-09;',
		'Unbekannt;Ziel;beide;fernbus;160;3;1;2026-12-10;'
	].join('\n');
	const result = await run(t.env, 'receipt_import', { beleg:beleg.id, csv });
	assert.equal(result.created, 2);
	assert.equal(result.errors[0].line, 3);
	const { preise, pruefliste } = await run(t.env, 'receipts');
	assert.equal(preise[0].school, t.school);
	assert.equal(preise[0].betrag, 24.5);
	assert.equal(preise[0].felder.betrag.konfidenz, 1);
	assert.equal(preise[1].school, null);
	assert.match(preise[1].hinweise.join(' '), /Schule/);
	// Beide Zeilen haben Hinweise. Die Namenszuordnung der ersten Zeile hat die niedrigere Konfidenz.
	assert.deepEqual(pruefliste, preise.map(p => p.id));
	assert.ok(!JSON.stringify(t.store.entries).includes('TAB-11'));
	const { csv: vorlage } = await run(t.env, 'receipt_template');
	assert.match(vorlage, /buchungsnummer/);
	const beispiel = await run(t.env, 'receipt_import', { beleg:beleg.id, csv:vorlage });
	assert.deepEqual(beispiel, { created:1, errors:[] });
});

test('Nur der Beleglauf bewertet vorhandene Optionen, der Gesamtlauf protokolliert ausgeschaltete Belege', async () => {
	const t = await setup(), { beleg } = await t.add();
	for (let i = 0; i < 5; i++) await run(t.env, 'fare_put', { fare:payload({ beleg:beleg.id, school:t.school, betrag:100 + i * 4, geprueft:true }) });
	const o = { id:'op-beleg', group:t.group, school:t.school, event:t.event, mode:'bahn', dir:'hin', dep:null, arr:null, minutes:120, transfers:0,
		legs:[], agencies:[], selected:true, rank:1, requestedDate:'2027-03-10', date:'2027-03-10', substitute:false, needsExtraDay:false, estimated:false,
		source:{ name:'Test', at }, prices:[{ total:120, perPerson:30, currency:'EUR', source:'Formel', at, status:'schaetzung' },
			{ total:140, perPerson:35, currency:'EUR', source:'Tarif', at, status:'tarif' }], links:[], hints:[] };
	await t.store.put('option', o);
	await run(t.env, 'run_event', { event:t.event, group:t.group, only:'belege_historie' });
	const price = bestPrice((await t.store.list('option'))[0]);
	assert.deepEqual([price.status, price.tool, price.total, price.perPerson], ['beleg', 'belege_historie', 108, 27]);
	assert.match(price.source, /5 Belege ab 2026 \(Relation\)/);
	assert.ok(price.at);
	const einzeln = await run(t.env, 'fetch_prices', { option:o.id, provider:'belege_historie' });
	assert.equal(einzeln.price.status, 'beleg');
	const stats = await run(t.env, 'receipt_stats');
	assert.equal(stats.anzahl, 5);
	assert.equal(stats.geprueft, 5);
	assert.equal(stats.relationen[0].median, 27);
	assert.equal(t.urls.length, 0);
	await t.store.setProvider('belege_historie', false);
	await t.store.setProvider('transitous', false);
	const result = await run(t.env, 'run_event', { event:t.event, group:t.group });
	assert.equal(result.done, true);
	assert.ok(t.store.entries.some(e => e.run === result.run && e.provider === 'belege_historie' && e.state === 'uebersprungen'));
	assert.ok(!(await t.store.list('option'))[0].prices.some(p => p.status === 'beleg'));
});

test('Löschfrist ist ein Kalenderdatum drei oder fünf Jahre nach der Schlusszahlung', async () => {
	const { loeschfrist } = await logic();
	assert.equal(loeschfrist({ schlusszahlung:'2027-03-10' }), '2032-03-10');
	assert.equal(loeschfrist({ schlusszahlung:'2027-03-10', zuschussBis60000:true }), '2030-03-10');
	assert.equal(loeschfrist({}), null);
	const t = await setup();
	await run(t.env, 'upsert_event', { id:t.event, schlusszahlung:'2027-03-10', zuschussBis60000:true });
	await run(t.env, 'upsert_event', { id:t.event, name:'Neuer Name' });
	assert.equal((await run(t.env, 'list_events'))[0].loeschfrist, '2030-03-10');
});

test('Verworfene Belege verlieren ihre Freigaben und bleiben bis zur Wiederöffnung verworfen', async () => {
	const t = await setup(), { beleg } = await t.add();
	const fare = payload({ beleg:beleg.id, school:t.school, geprueft:true });
	const erste = await run(t.env, 'fare_put', { fare });
	await run(t.env, 'fare_put', { fare:{ ...fare, betrag:105 } });
	assert.equal((await run(t.env, 'receipt_stats')).geprueft, 2);

	await run(t.env, 'receipt_update', { beleg:beleg.id, status:'verworfen' });
	const verworfen = await run(t.env, 'receipts');
	assert.equal(verworfen.belege[0].status, 'verworfen');
	assert.deepEqual(verworfen.preise.map(p => p.geprueft), [false, false]);
	assert.equal((await run(t.env, 'receipt_stats')).geprueft, 0);
	assert.deepEqual((await run(t.env, 'receipt_stats')).relationen, []);
	await assert.rejects(run(t.env, 'fare_put', { fare:{ id:erste.fare.id, geprueft:true } }),
		error => error.status === 422 && error.message === 'Der Beleg ist verworfen.');
	await assert.rejects(run(t.env, 'fare_put', { fare }), error => error.status === 422 && error.message === 'Der Beleg ist verworfen.');

	const bearbeitet = await run(t.env, 'fare_put', { fare:{ id:erste.fare.id, tarif:'Bearbeitet' } });
	assert.equal(bearbeitet.fare.geprueft, false);
	await run(t.env, 'fare_delete', { fare:erste.fare.id });
	assert.equal((await run(t.env, 'receipts')).belege[0].status, 'verworfen');

	await run(t.env, 'receipt_update', { beleg:beleg.id, status:'pruefen' });
	const erneut = await run(t.env, 'receipts');
	assert.equal(erneut.preise[0].geprueft, false);
	await run(t.env, 'fare_put', { fare:{ id:erneut.preise[0].id, geprueft:true } });
	assert.equal((await run(t.env, 'receipt_stats')).geprueft, 1);
});

test('Ein Beleg braucht eine Datei mit passendem Hash und passender Signatur', async () => {
	const { env, files } = makeEnv();
	const add = (sha256, art = 'pdf') => run(env, 'receipt_add', { sha256, art });
	await assert.rejects(add(hash), e => e.status === 422 && e.message === 'Die Datei ist nicht hochgeladen.');
	await files.hochladen('%PDF-1.7', { sha256:hash });
	await assert.rejects(add(hash), e => e.status === 422 && /Prüfsumme oder zum Dateityp/.test(e.message));
	assert.equal(await files.read(hash), null);
	const falsch = await files.hochladen('unpassend');
	await assert.rejects(add(falsch), e => e.status === 422);
	assert.equal(await files.read(falsch), null);
	assert.deepEqual((await run(env, 'receipts')).belege, []);

	const pdf = await files.hochladen('%PDF-1.7');
	const { beleg: neu } = await run(env, 'receipt_add', { sha256:pdf, art:'pdf', media:'text/csv', bytes:1 });
	assert.deepEqual(neu.datei, { media:'application/pdf', bytes:8 });
	assert.equal((await add(pdf)).duplicate, true);
	assert.deepEqual((await run(env, 'receipts')).limits, { bytes:11534336 });
	assert.ok(env.store.entries.some(e => e.job.endsWith(': Hochladen') && e.state === 'ok'));
});

test('Altbelege können ihr Original nachtragen und geben Lesetoken erst danach aus', async () => {
	const { env, files, store } = makeEnv();
	const sha256 = await files.hochladen('%PDF-1.7');
	await store.put('beleg', { ...beleg, sha256 });
	assert.equal((await run(env, 'receipts')).belege[0].datei, null);
	await assert.rejects(run(env, 'receipt_file', { beleg:beleg.id }), e => e.status === 404);
	const ticket = await run(env, 'receipt_upload', { sha256, art:'pdf', bytes:8 });
	assert.equal(ticket.duplicate, false);
	const response = await run(env, 'receipt_add', { sha256, art:'pdf' });
	assert.equal(response.attached, true);
	assert.equal(response.duplicate, false);
	assert.equal(response.beleg.id, beleg.id);
	const access = await run(env, 'receipt_file', { beleg:beleg.id });
	assert.deepEqual(access, {
		bucket:'reise-belege', path:ticket.upload.path, token:'view-300', expires:300,
		media:'application/pdf', bytes:8
	});
	assert.equal(TOOLS.receipt_file.min, 'viewer');
	assert.equal(TOOLS.receipt_upload.min, 'editor');
	assert.equal((await run(env, 'receipt_upload', { sha256, art:'pdf', bytes:8 })).duplicate, true);
});

test('Beleglöschung löscht zuerst die Datei und lässt bei Speicherfehler die Dokumente stehen', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	await run(t.env, 'fare_put', { fare:payload({ beleg:neu.id, school:t.school }) });
	t.files.failRemove = true;
	await assert.rejects(run(t.env, 'receipt_delete', { beleg:neu.id }), e => e.status === 502);
	assert.equal((await run(t.env, 'receipts')).preise.length, 1);
	assert.equal((await run(t.env, 'receipts')).belege.length, 1);
	t.files.failRemove = false;
	await run(t.env, 'receipt_delete', { beleg:neu.id });
	assert.equal(await t.files.read(neu.sha256), null);
	assert.equal((await run(t.env, 'receipts')).belege.length, 0);
	assert.equal((await run(t.env, 'receipts')).preise.length, 0);
});

test('Upload meldet Größenfehler früh und räumt nur alte verwaiste Objekte auf', async () => {
	const { env, files } = makeEnv();
	const old = '2026-11-27T08:59:59Z';
	const entfernt = await files.hochladen('verwaist', { at:old });
	const frisch = await files.hochladen('frisch');
	const behalten = await files.hochladen('%PDF-1.7', { at:old });
	await run(env, 'receipt_add', { sha256:behalten, art:'pdf' });
	await assert.rejects(run(env, 'receipt_upload', { sha256:hash, art:'pdf', bytes:11534337 }), e => e.status === 422);
	await assert.rejects(run(env, 'receipt_upload', { sha256:hash, art:'sonstig', bytes:8 }), e => e.status === 422);
	const { upload } = await run(env, 'receipt_upload', { sha256:hash, art:'pdf', bytes:11534336 });
	assert.ok(upload.path.endsWith('/' + hash));
	assert.equal(await files.read(entfernt), null);
	assert.ok(await files.read(frisch));
	assert.ok(await files.read(behalten));
});

test('Belegimport kann CSV direkt aus dem privaten Speicher einlesen', async () => {
	const { env, files } = makeEnv();
	const text = 'richtung;verkehrsmittel;betrag;jugendliche;erwachsene;reisedatum\nhin;bahn;44;2;1;2026-12-02';
	const sha256 = await files.hochladen(text);
	const { beleg: neu } = await run(env, 'receipt_add', { sha256, art:'excel' });
	assert.deepEqual(neu.datei, { media:'text/csv', bytes:text.length });
	assert.deepEqual(await run(env, 'receipt_import', { beleg:neu.id }), { created:1, errors:[] });
	assert.equal((await run(env, 'receipts')).preise[0].betrag, 44);
	assert.ok(!JSON.stringify(env.store.entries).includes(text));
});

test('Storage-Downloadfehler unterscheidet fehlende Datei anhand der exakten Suche', async () => {
	const { stripTypeScriptTypes } = await import('node:module');
	const { Fail, belegHash, BELEG_BUCKET } = await import('../supabase/functions/_shared/reise/modell.ts');
	const edge = readFileSync(new URL('../supabase/functions/reise/index.ts', import.meta.url), 'utf8');
	const source = edge.slice(edge.indexOf('function makeFiles('), edge.indexOf('Deno.serve('));
	const ws = '00000000-0000-4000-8000-000000000001';
	let result = { data: [] };
	const db = { storage: { from: () => ({
		download: async path => {
			assert.equal(path, ws + '/' + hash);
			return { error: { status:400, message:'Object not found' } };
		},
		list: async (prefix, options) => {
			assert.equal(prefix, ws);
			assert.deepEqual(options, { search:hash, limit:1 });
			return result;
		}
	}) } };
	const makeFiles = new Function('db', 'Fail', 'belegHash', 'BELEG_BUCKET',
		stripTypeScriptTypes(source) + '\nreturn makeFiles;')(db, Fail, belegHash, BELEG_BUCKET);
	const files = makeFiles(ws);
	assert.equal(await files.read(hash), null);
	result = { data: [{ name:hash }] };
	await assert.rejects(files.read(hash), e => e.status === 502);
	result = { error: { status:503 } };
	await assert.rejects(files.read(hash), e => e.status === 502);
});

test('Schulzuordnung priorisiert Kennung und Ort, löst Mehrdeutigkeit nur bei eindeutigem Namen', async () => {
	const { findeSchule, normOrt } = await logic();
	const schools = [
		{ id:'sc-1', name:'Schule A', place:'Łódź', country:'PL' },
		{ id:'sc-2', name:'Schule A', place:'Kraków', country:'PL' }
	];
	assert.equal(normOrt('  ŁÓDŹ / Śródmieście  '), 'lodz srodmiescie');
	assert.equal(findeSchule(schools, { ort:'Lodz', name:'Schule A' }).school.id, 'sc-1');
	assert.equal(findeSchule(schools, { id:'sc-2', ort:'Lodz' }).konfidenz, 1);
	assert.match(findeSchule(schools, { name:'Schule A' }).grund, /mehrdeutig/);
	schools.push({ id:'sc-3', name:'Schule B', place:'Łódź', country:'PL' });
	assert.equal(findeSchule(schools, { ort:'Lodz', land:'pl' }).school, null);
	assert.equal(findeSchule(schools, { ort:'Lodz', name:'Schule B – PL' }).school.id, 'sc-3');
	assert.equal(findeSchule(schools, { ort:'Krakow', land:'DE' }).school, null);
	assert.equal(findeSchule(schools, { name:'Schule B' }).konfidenz, 0.7);
});

test('Zielzuordnung verknüpft eine Projektwoche nur bei passendem Datum', async () => {
	const { findeZiel } = await logic();
	const events = [
		{ id:'ev-1', name:'SchulBrücke West', place:'Mönchengladbach', lat:51.2, lon:6.4, arrivalDate:'2026-10-10' },
		{ id:'ev-2', name:'SchulBrücke Nord', place:'Berlin', lat:52.5, lon:13.4, arrivalDate:'2026-10-11' }
	];
	assert.equal(findeZiel(events, { projekt:'SB 06-2026 Monchengladbach', anreisetag:'2026-10-17' }).event, 'ev-1');
	const alt = findeZiel(events, { ziel:'Mönchengladbach', anreisetag:'2025-10-10' });
	assert.equal(alt.event, null);
	assert.equal(alt.konfidenz, 0.8);
	assert.deepEqual(alt.ziel, { name:'Mönchengladbach', lat:51.2, lon:6.4 });
	assert.equal(findeZiel(events, { projekt:'SchulBrücke 06-2026', anreisetag:'2026-10-10' }), null);
	assert.equal(findeZiel(events, { projekt:'Berliner Ort' }), null);
});

test('Preiszuordnung übernimmt Ortsmerkmale und Personen der Gruppe, der Abzug verändert den Preis nicht', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const fare = payload({ beleg:neu.id, school:undefined, event:undefined, jugendliche:0, erwachsene:1, betrag:300 });
	const zuordnung = { ort:'Start', land:'DE', projekt:'SB 03 Ziel', anreisetag:'2027-03-10' };
	const params = { fare, zuordnung, personenOffen:true, abzug:600 };
	const gr = (await run(t.env, 'fare_put', params)).fare;
	assert.deepEqual([gr.school, gr.event, gr.ziel.name, gr.jugendliche, gr.erwachsene], [t.school, t.event, 'Ziel', 3, 1]);
	assert.deepEqual([gr.felder.school.konfidenz, gr.felder.event.konfidenz, gr.felder.jugendliche.konfidenz], [0.9, 0.9, 0.6]);

	const alt = (await run(t.env, 'fare_put', { ...params, zuordnung:{ ...zuordnung, anreisetag:'2026-03-10' } })).fare;
	assert.deepEqual([alt.event, alt.jugendliche, alt.erwachsene, alt.betrag, alt.betragEur], [null, 6, 0, 300, 300]);
	assert.match(alt.felder.erwachsene.fundstelle, /600 € ÷ 100 €/);
	assert.equal(alt.ziel.name, 'Ziel');
	assert.ok(!alt.hinweise.includes('Projektwoche nicht zugeordnet'));
	assert.ok(!alt.hinweise.includes('Zielort nicht zugeordnet'));
	const offen = (await run(t.env, 'fare_put', { ...params, fare:{ ...fare, school:null }, zuordnung })).fare;
	assert.equal(offen.school, null);
	const ohneOrt = (await run(t.env, 'fare_put', { fare:{ ...fare, nach:'Anderer Ort' }, zuordnung:{ ort:'Unbekannt' } })).fare;
	assert.ok(ohneOrt.hinweise.includes('Schule nicht zugeordnet (keine Schule in Unbekannt)'));
	assert.ok(ohneOrt.hinweise.includes('Zielort nicht zugeordnet'));
	assert.ok(!ohneOrt.hinweise.includes('Projektwoche nicht zugeordnet'));
	assert.ok((await run(t.env, 'receipts')).preise.find(f => f.id === ohneOrt.id).hinweise.includes(
		'Schule nicht zugeordnet (keine Schule in Unbekannt)'));
	const update = await run(t.env, 'receipt_update', { beleg:neu.id, abzug:600 });
	assert.equal(update.beleg.abzug, 600);
	await assert.rejects(run(t.env, 'receipt_update', { beleg:neu.id, abzug:-1 }), e => e.status === 422);
});

test('Diagrammpunkte nutzen Landesausreißer, Erasmus-Bänder und Preise je Richtung', async () => {
	const { belegPunkte } = await logic();
	const data = [
		...fares([30, 60, 90, 120, 600]),
		{ ...base, id:'flug', mode:'flug', km:500, proPersonEur:154.5, beleg:'bl-2', route:'Start – Ziel', reisedatum:'2027-01-01' },
		{ ...base, id:'nah', km:5, mode:'pkw' },
		{ ...base, id:'null-km', km:0 },
		{ ...base, id:'ignoriert', zaehlt:false },
		{ ...base, id:'vorlaeufig', geprueft:false },
		{ ...base, id:'unvollstaendig', ziel:null }
	];
	const schools = [{ ...school, id:base.school, country:'DE' }];
	const { punkte, budget, kennzahlen } = belegPunkte(data, schools, { vorlaeufig:false });
	const byId = id => punkte.find(p => p.id === id);
	assert.deepEqual(punkte.filter(p => p.ausreisser).map(p => p.id), ['bp-4']);
	assert.deepEqual(byId('flug'), {
		id:'flug', beleg:'bl-2', school:base.school, land:'DE', ziel:'Ziel', mode:'flug', km:500,
		preis:154.5, satz:0.309, jahr:2027, reisedatum:'2027-01-01', geprueft:true, ausreisser:false,
		budget:154.5, anteil:1, route:'Start – Ziel'
	});
	assert.deepEqual([byId('bp-0').budget, byId('bp-0').anteil], [142.5, 30 / 142.5]);
	assert.deepEqual([byId('nah').budget, byId('nah').anteil, byId('null-km').satz], [null, null, null]);
	for (const id of ['ignoriert','vorlaeufig','unvollstaendig']) assert.equal(byId(id), undefined);
	assert.equal(belegPunkte(data, schools, { vorlaeufig:true }).punkte.find(p => p.id === 'vorlaeufig').geprueft, false);
	assert.deepEqual(kennzahlen, { preise:8, belege:2, medianSatz:0.309, ueberBudget:1, mitBudget:6, jahre:[2023, 2027] });
	assert.equal(budget.jahr, 2027);
	assert.equal(budget.quelle, calc.ERASMUS['2027'].quelle);
	assert.equal(budget.stufen.length, calc.ERASMUS['2027'].baender.length);
	assert.deepEqual(budget.stufen[2], { vonKm:500, bisKm:1999, green:417, nonGreen:309 });
	assert.deepEqual(belegPunkte([], schools, {}).kennzahlen,
		{ preise:0, belege:0, medianSatz:null, ueberBudget:0, mitBudget:0, jahre:[null, null] });
});

test('Vorläufige Statistik und Sammelübernahme berücksichtigen Vollständigkeit, Hinweise und Belegstatus', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const { beleg: verworfen } = await run(t.env, 'receipt_add', {
		sha256:await t.files.hochladen('%PDF-1.7 verworfen'), art:'pdf'
	});
	const fare = payload({ beleg:neu.id, school:t.school });
	const gut = (await run(t.env, 'fare_put', { fare })).fare;
	const warn = (await run(t.env, 'fare_put', { fare:{ ...fare, felder:{ betrag:{ fundstelle:'Seite 1', konfidenz:0 } } } })).fare;
	const offen = (await run(t.env, 'fare_put', { fare:{ ...fare, school:null } })).fare;
	await run(t.env, 'fare_put', { fare:{ ...fare, beleg:verworfen.id } });
	await run(t.env, 'receipt_update', { beleg:verworfen.id, status:'verworfen' });
	const normal = await run(t.env, 'receipt_stats');
	assert.deepEqual([normal.vorlaeufig, normal.ungeprueftEnthalten, normal.relationen.length], [false, 0, 0]);
	assert.deepEqual(normal.punkte, []);
	assert.equal(normal.kennzahlen.preise, 0);
	const provisional = await run(t.env, 'receipt_stats', { vorlaeufig:true });
	assert.deepEqual(provisional.punkte.map(p => p.id).sort(), [gut.id, warn.id].sort());
	assert.ok(provisional.punkte.every(p => p.beleg === neu.id && p.geprueft === false));
	assert.equal(provisional.budget.jahr, 2027);
	assert.deepEqual([provisional.kennzahlen.preise, provisional.kennzahlen.belege], [2, 1]);
	assert.deepEqual([provisional.vorlaeufig, provisional.ungeprueftEnthalten, provisional.relationen[0].anzahl], [true, 2, 2]);
	const historic = await run(t.env, 'provider_run', { provider:'belege_historie' });
	assert.equal(historic.result.status, 'leer');
	const limited = await run(t.env, 'fares_accept', { fares:[warn.id, offen.id] });
	assert.equal(limited.accepted, 0);
	assert.equal(limited.skipped.length, 2);
	const result = await run(t.env, 'fares_accept');
	assert.equal(result.accepted, 1);
	assert.equal(result.skipped.length, 3);
	assert.equal((await run(t.env, 'receipts')).preise.find(p => p.id === gut.id).geprueft, true);
	assert.equal((await run(t.env, 'receipt_stats')).geprueft, 1);
	assert.deepEqual((await run(t.env, 'receipt_stats')).punkte.map(p => [p.id, p.geprueft]), [[gut.id, true]]);
	assert.equal(t.store.entries.filter(e => e.job.endsWith(': Sammelübernahme') && e.state === 'ok').length, 1);
});

test('Tabellenimport löst gleiche Schulnamen mit Ort und Land auf und setzt das Ziel', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const [first] = await t.store.list('school');
	await t.store.put('school', { ...first, id:'sc-anderer-ort', place:'Anderer Ort' });
	const csv = 'schule;ort;land;ziel;richtung;verkehrsmittel;betrag;jugendliche;erwachsene;reisedatum\n'
		+ 'Schule;Start;DE;Ziel;hin;bahn;84;3;1;2027-03-10';
	assert.equal((await run(t.env, 'receipt_import', { beleg:neu.id, csv })).created, 1);
	const [preis] = (await run(t.env, 'receipts')).preise;
	assert.equal(preis.school, t.school);
	assert.equal(preis.event, null);
	assert.equal(preis.ziel.name, 'Ziel');
	assert.match((await run(t.env, 'receipt_template')).csv, /^schule;ort;land;/);
});

test('Alte Projektwochenhinweise werden beim Anzeigen und bei der Sammelübernahme richtig bewertet', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const payloadMitZiel = payload({ beleg:neu.id, school:t.school, event:null, ziel, betrag:300 });
	const { fare } = await run(t.env, 'fare_put', { fare:payloadMitZiel });
	const { fare: ohne } = await run(t.env, 'fare_put', { fare:{ ...payloadMitZiel, ziel:null } });
	for (const preis of [fare, ohne]) {
		await t.store.put('belegpreis', { ...preis, hinweise:['Projektwoche nicht zugeordnet'] });
	}
	const { preise } = await run(t.env, 'receipts');
	assert.deepEqual(preise.find(p => p.id === fare.id).hinweise, []);
	assert.deepEqual(preise.find(p => p.id === ohne.id).hinweise, ['Zielort nicht zugeordnet']);
	const { accepted, skipped } = await run(t.env, 'fares_accept', { fares:[fare.id, ohne.id] });
	assert.equal(accepted, 1);
	assert.deepEqual(skipped.map(p => p.id), [ohne.id]);
});

test('Altdokumente ohne Korrekturfelder werden gelesen, geändert, gezählt und erledigt', async () => {
	const t = await setup();
	const altbeleg = { ...beleg, status:'pruefen', datei:null };
	const altpreis = { ...base, beleg:altbeleg.id, school:t.school, event:t.event, geprueft:false };
	await t.store.put('beleg', altbeleg);
	await t.store.put('belegpreis', altpreis);
	const alt = await run(t.env, 'receipts');
	assert.deepEqual([alt.belege[0].anmerkung, alt.belege[0].lesefehler, alt.belege[0].erledigtAm, alt.belege[0].zustand], ['', null, null, 'pruefen']);
	assert.deepEqual([alt.preise[0].route, alt.preise[0].besonderheit, alt.preise[0].besonderheitText, alt.preise[0].zaehlt], ['', null, '', true]);
	const { fare } = await run(t.env, 'fare_put', { fare:{ id:altpreis.id, route:'Start – Ziel' } });
	assert.equal(fare.zaehlt, true);
	await run(t.env, 'receipt_resolve', { beleg:altbeleg.id, anmerkung:'Fahrt geprüft' });
	assert.equal((await run(t.env, 'receipt_stats')).geprueft, 1);
	assert.equal((await run(t.env, 'receipts')).belege[0].anmerkung, 'Fahrt geprüft');
});

test('Sonderpreise halten die Belegsumme vollständig und beeinflussen die Statistik nicht', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const fare = payload({ beleg:neu.id, school:t.school, betrag:200, route:'Start – Ziel', geprueft:true });
	await run(t.env, 'receipt_update', { beleg:neu.id, summe:250, waehrung:'EUR' });
	const ausnahme = await run(t.env, 'fare_put', { fare:{ ...fare, betrag:50, besonderheit:'lehrerwechsel' } });
	assert.equal(ausnahme.fare.zaehlt, false);
	const { fare: regulaer } = await run(t.env, 'fare_put', { fare });
	const preise = (await run(t.env, 'receipts')).preise;
	assert.ok(preise.every(p => !p.hinweise.some(h => h.includes('Teilbeträge'))));

	const stats = await run(t.env, 'receipt_stats');
	assert.deepEqual([stats.geprueft, stats.ausgenommen, stats.relationen[0].anzahl], [1, 1, 1]);
	assert.deepEqual(stats.relationen[0].routen, ['Start – Ziel']);
	assert.equal(stats.relationen[0].median, regulaer.proPersonEur);
	const { belegStatistik } = await logic();
	const anfrage = { von:school, nach:ziel, land:'DE', mode:'bahn' };
	const probes = Array.from({ length:5 }, (_, i) => ({ ...base, id:'bp-x' + i, schule:school, zaehlt:false }));
	assert.equal(belegStatistik(probes, anfrage), null);
	for (let i = 0; i < 3; i++) await run(t.env, 'fare_put', { fare:{ ...fare, betrag:50, zaehlt:false } });
	const tool = await run(t.env, 'provider_run', { provider:'belege_historie', input:{
		von:{ lat:52, lon:13, land:'DE' }, nach:{ lat:50, lon:10 }, datum:'2027-03-10', verkehrsmittel:'bahn'
	} });
	assert.equal(tool.result.status, 'leer');
	const warn = await run(t.env, 'fare_put', { fare:{ ...fare, besonderheit:'mehrere_startorte', besonderheitText:'Zwei Orte' } });
	assert.ok(warn.fare.hinweise.includes('Besonderheit (Zwei Orte): prüfen, ob der Preis in die Auswertung gehört'));
	await assert.rejects(run(t.env, 'fare_put', { fare:{ ...fare, route:'X'.repeat(301) } }), e => e.status === 422);
});

test('Erledigen prüft erst alle Preise und erlaubt ausgenommene Preise ohne Zuordnung', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const { fare: gut } = await run(t.env, 'fare_put', { fare:payload({ beleg:neu.id, school:t.school }) });
	const { fare: offen } = await run(t.env, 'fare_put', { fare:payload({ beleg:neu.id, school:null, event:null }) });
	const vorher = await run(t.env, 'receipts');
	await assert.rejects(run(t.env, 'receipt_resolve', { beleg:neu.id, anmerkung:'Test' }),
		e => e.status === 422 && e.message.includes(offen.id) && /Schule.*Zielort/.test(e.message));
	assert.deepEqual(await run(t.env, 'receipts'), vorher);
	await run(t.env, 'fare_put', { fare:{ id:offen.id, zaehlt:false } });
	await run(t.env, 'receipt_resolve', { beleg:neu.id, anmerkung:'Fahrt geprüft' });
	const nachher = await run(t.env, 'receipts');
	assert.ok(nachher.preise.every(p => p.geprueft));
	const datum = t.env.now().toISOString();
	assert.deepEqual([nachher.belege[0].zustand, nachher.belege[0].erledigtAm, nachher.belege[0].aufbewahrenBis,
		nachher.belege[0].anmerkung], ['erledigt', datum, calc.addDays(datum.slice(0, 10), 90), 'Fahrt geprüft']);
	await run(t.env, 'receipt_update', { beleg:neu.id, status:'pruefen' });
	assert.equal((await run(t.env, 'receipts')).belege[0].erledigtAm, null);
	await run(t.env, 'fare_put', { fare:{ id:gut.id, geprueft:false } });
	await run(t.env, 'receipt_update', { beleg:neu.id, lesefehler:'Lesen fehlgeschlagen' });
	await run(t.env, 'fares_accept', { fares:[gut.id] });
	const erledigt = (await run(t.env, 'receipts')).belege[0];
	assert.equal(erledigt.zustand, 'erledigt');
	assert.equal(erledigt.lesefehler, null);
});

test('Belege zeigen alle fünf Zustände und das Löschen der Datei erhält Beleg und Preise', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const akt = async () => (await run(t.env, 'receipts')).belege[0];
	assert.equal((await akt()).zustand, 'ungelesen');
	await run(t.env, 'receipt_update', { beleg:neu.id, lesefehler:'Datei konnte nicht gelesen werden' });
	assert.equal((await akt()).zustand, 'fehler');
	await assert.rejects(run(t.env, 'receipt_resolve', { beleg:neu.id }), e => e.status === 422);
	await run(t.env, 'receipt_resolve', { beleg:neu.id, ohnePreise:true });
	assert.equal((await akt()).zustand, 'erledigt');
	await assert.rejects(run(t.env, 'receipt_update', { beleg:neu.id, lesefehler:'X'.repeat(201) }), e => e.status === 422);
	await run(t.env, 'fare_put', { fare:payload({ beleg:neu.id, school:null, event:null }) });
	const pruefen = await akt();
	assert.equal(pruefen.zustand, 'pruefen');
	assert.equal(pruefen.erledigtAm, null);
	assert.equal(pruefen.offen, 2);
	await run(t.env, 'receipt_update', { beleg:neu.id, status:'verworfen' });
	assert.equal((await akt()).zustand, 'verworfen');
	t.files.failRemove = true;
	await assert.rejects(run(t.env, 'receipt_file_delete', { beleg:neu.id }), e => e.status === 502);
	assert.ok((await akt()).datei);
	t.files.failRemove = false;
	await run(t.env, 'receipt_file_delete', { beleg:neu.id });
	assert.equal((await akt()).datei, null);
	assert.equal((await akt()).aufbewahrenBis, null);
	assert.equal((await run(t.env, 'receipts')).preise.length, 1);
	assert.equal(await t.files.read(neu.sha256), null);
});

test('Gesamtzahl der Reisenden aus dem Beleg geht vor Gruppe und Teilnahmebeiträgen', async () => {
	const t = await setup(), { beleg: neu } = await t.add();
	const fare = payload({ beleg:neu.id, school:undefined, event:undefined, jugendliche:0, erwachsene:1, betrag:800 });
	const zuordnung = { ort:'Start', land:'DE', projekt:'SB 03 Ziel', anreisetag:'2027-03-10' };
	// Beleg nennt 8 Reisende, Teilnahmebeiträge für 7: sieben Jugendliche und eine Begleitung
	const mit = (await run(t.env, 'fare_put', { fare, zuordnung, personenOffen:true, personenGesamt:8, abzug:700 })).fare;
	assert.deepEqual([mit.jugendliche, mit.erwachsene, mit.proPersonEur], [7, 1, 100]);
	assert.equal(mit.felder.jugendliche.konfidenz, 0.85);
	assert.match(mit.felder.erwachsene.fundstelle, /8 Reisende laut Beleg/);
	assert.ok(!mit.hinweise.some(h => /Konfidenzschwelle/.test(h)));
	// ohne Teilnahmebeiträge ist nur die Aufteilung offen, der Preis je Person stimmt trotzdem
	const ohne = (await run(t.env, 'fare_put', { fare:{ ...fare, betrag:801 }, zuordnung, personenOffen:true, personenGesamt:8 })).fare;
	assert.deepEqual([ohne.jugendliche + ohne.erwachsene, ohne.proPersonEur], [8, 100.13]);
	assert.match(ohne.felder.jugendliche.fundstelle, /Aufteilung/);
	// mehr Beiträge als Reisende: alle zählen als Jugendliche
	const viele = (await run(t.env, 'fare_put', { fare:{ ...fare, betrag:802 }, zuordnung, personenOffen:true, personenGesamt:5, abzug:700 })).fare;
	assert.deepEqual([viele.jugendliche, viele.erwachsene], [5, 0]);
	await assert.rejects(run(t.env, 'fare_put', { fare:{ ...fare, betrag:803 }, personenOffen:true, personenGesamt:0 }), e => e.status === 422);
	await assert.rejects(run(t.env, 'fare_put', { fare:{ ...fare, betrag:804 }, personenOffen:true, personenGesamt:81 }), e => e.status === 422);
});

test('Protokoll behält den Plausibilitätshinweis ohne die freie Beschreibung', async () => {
	const t = await setup(), { beleg } = await t.add();
	const text = 'Interne Beschreibung';
	const { fare } = await run(t.env, 'fare_put', { fare:payload({
		beleg:beleg.id, school:t.school, event:t.event, herkunft:'ki', besonderheit:'sonstiges', besonderheitText:text
	}) });
	assert.ok(fare.hinweise.some(hinweis => hinweis.includes(text)));
	await run(t.env, 'fare_put', { fare:{ id:fare.id, betrag:120 } });
	assert.ok(t.store.korrekturen[0].hinweise.some(hinweis => hinweis.startsWith('Besonderheit')));
	assert.ok(!JSON.stringify(t.store.korrekturen).includes(text));
});

test('Ein Protokollfehler lässt den geänderten Belegpreis gespeichert', async test => {
	const t = await setup(), { beleg } = await t.add();
	const error = test.mock.method(console, 'error', () => {});
	const { fare } = await run(t.env, 'fare_put', { fare:payload({ beleg:beleg.id, school:t.school, event:t.event, herkunft:'ki' }) });
	t.store.correctionAdd = async () => { throw new Error('interne Eintragsdaten'); };
	await run(t.env, 'fare_put', { fare:{ id:fare.id, betrag:120 } });
	assert.equal(t.store.docs.belegpreis.get(fare.id).betrag, 120);
	assert.deepEqual(error.mock.calls.map(call => call.arguments), [['Belegkorrekturen konnten nicht protokolliert werden.']]);
});
