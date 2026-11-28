/** Korrekturprotokoll (Teil A) und Vorausfüllen (Teil B) nach der Vorgabe „auftrag-tests-korrektur“.
 * Die protokollierten Funktionen existieren noch nicht – diese Tests sind die Vorlage, nicht der Spiegel. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as calc from '../supabase/functions/_shared/reise/rechnen.ts';
import { findeSchule } from '../supabase/functions/_shared/reise/belege.ts';
import { TOOLS } from '../supabase/functions/_shared/reise/werkzeuge.ts';
import { makeEnv } from './helfer.mjs';

const at = '2026-11-28T10:00:00Z';
const run = (env, name, params = {}) => TOOLS[name].run(env, params);
const sha = n => 'a'.repeat(60) + String(n).padStart(4, '0');
const belegVon = (n, extra = {}) => ({
	id: `blg-${n}`, sha256: sha(n), art: 'pdf', typ: 'ticket', bezeichnung: `Beleg ${n}`, seiten: 1, eingang: at,
	summe: 100, waehrung: 'EUR', status: 'pruefen', datei: null, abzug: null, anmerkung: '', lesefehler: null, erledigtAm: null, ...extra
});
const payload = (extra = {}) => ({
	beleg: 'blg-1', dir: 'hin', mode: 'bahn', von: 'Start', nach: 'Ziel', betrag: 100, waehrung: 'EUR',
	jugendliche: 3, erwachsene: 1, buchungsdatum: '2026-11-22', reisedatum: '2026-12-08', ...extra
});
const preise = async t => (await run(t.env, 'receipts')).preise;

async function setup() {
	const t = makeEnv();
	const { id: event } = await run(t.env, 'upsert_event', { id: 'ev-1', name: 'Woche', place: 'Ziel', lat: 50, lon: 10, arrivalDate: '2027-03-10', departureDate: '2027-03-15' });
	const { groups } = await run(t.env, 'import_groups', { event, rows: [{ schule: 'Schule', ort: 'Start', land: 'DE', lat: 52, lon: 13, schueler: 3, begleitungen: 1 }] });
	Object.assign(t, { event, group: groups[0].group, school: groups[0].school });
	return t;
}

// ---------- Teil A: Korrekturprotokoll ----------

test('Jede geänderte Feldänderung an KI- und Tabellenpreisen wird protokolliert', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki', felder: {
		betrag: { fundstelle: 'Seite 1', konfidenz: 0.9 }, richtung: { fundstelle: 'Seite 1', konfidenz: 0.8 },
		verkehrsmittel: { fundstelle: 'Seite 1', konfidenz: 0.7 } } }) });
	const vorher = (await preise(t)).find(p => p.id === fare.id);
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 150, dir: 'rueck', mode: 'fernbus', von: 'Halt', ziel: { name: 'Neu', lat: 50, lon: 10 } } });
	const eintraege = t.store.korrekturen.filter(e => e.art === 'feld');
	assert.equal(eintraege.length, 5, 'je geändertem Feld ein Eintrag');
	assert.deepEqual(eintraege.map(e => e.feld).sort(), ['betrag', 'dir', 'mode', 'von', 'ziel']);
	for (const e of eintraege) {
		assert.equal(e.beleg, 'blg-1');
		assert.equal(e.preis, fare.id);
		assert.equal(e.herkunft, 'ki');
		assert.equal(e.belegTyp, 'ticket');
		assert.deepEqual(e.hinweise, vorher.hinweise, 'Hinweise vor der Änderung');
	}
	const feld = name => eintraege.find(e => e.feld === name);
	assert.deepEqual([feld('betrag').vorher, feld('betrag').nachher, feld('betrag').konfidenz], [100, 150, 0.9]);
	assert.deepEqual([feld('dir').vorher, feld('dir').nachher, feld('dir').konfidenz], ['hin', 'rueck', 0.8], 'Konfidenz unter dem Namen des Lesers');
	assert.deepEqual([feld('mode').vorher, feld('mode').nachher, feld('mode').konfidenz], ['bahn', 'fernbus', 0.7], 'Konfidenz unter dem Namen des Lesers');
	assert.deepEqual([feld('von').vorher, feld('von').nachher, feld('von').konfidenz], ['Start', 'Halt', null]);
	assert.deepEqual([feld('ziel').vorher, feld('ziel').nachher], [null, 'Neu'], 'bei ziel nur der Name');
	const tabBeleg = belegVon(2, { summe: 200 });
	await t.store.put('beleg', tabBeleg);
	const tabelle = await run(t.env, 'fare_put', { fare: payload({ beleg: tabBeleg.id, herkunft: 'tabelle', dir: 'rueck' }) });
	await run(t.env, 'fare_put', { fare: { id: tabelle.fare.id, betrag: 180 } });
	const tabEintrag = t.store.korrekturen.find(e => e.preis === tabelle.fare.id);
	assert.equal(tabEintrag.art, 'feld');
	assert.equal(tabEintrag.herkunft, 'tabelle');
	assert.deepEqual([tabEintrag.vorher, tabEintrag.nachher], [100, 180]);
});

test('Kein Eintrag ohne Änderung und bei Handpreisen', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki', school: t.school, event: t.event, ziel: { name: 'Ziel', lat: 50, lon: 10 } }) });
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 150 } });
	assert.equal(t.store.korrekturen.length, 1);
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 150, jugendliche: 3 } });
	assert.equal(t.store.korrekturen.length, 1, 'gleiche Werte erneut senden');
	await run(t.env, 'fare_put', { fare: { id: fare.id, geprueft: true } });
	assert.equal(t.store.korrekturen.length, 1, 'nur geprueft setzen');
	await t.store.put('beleg', belegVon(2));
	const hand = await run(t.env, 'fare_put', { fare: payload({ beleg: 'blg-2', dir: 'rueck' }) });
	await run(t.env, 'fare_put', { fare: { id: hand.fare.id, betrag: 120 } });
	assert.equal(t.store.korrekturen.length, 1, 'Handpreise werden nie protokolliert');
	assert.ok(t.store.korrekturen.every(e => e.preis === fare.id));
});

test('Neuer Handpreis auf einem Beleg mit KI-Preis wird als neu vermerkt', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }) });
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ dir: 'rueck', mode: 'fernbus', betrag: 55 }) });
	assert.equal(t.store.korrekturen.length, 1);
	const eintrag = t.store.korrekturen[0];
	assert.equal(eintrag.art, 'neu');
	assert.equal(eintrag.beleg, 'blg-1');
	assert.equal(eintrag.preis, fare.id);
	assert.equal(eintrag.feld, null);
	assert.equal(eintrag.vorher, null);
	assert.deepEqual(eintrag.nachher, { dir: 'rueck', mode: 'fernbus', betrag: 55, waehrung: 'EUR' });
	assert.equal(eintrag.herkunft, 'hand');
	assert.equal(eintrag.belegTyp, 'ticket');
	await t.store.put('beleg', belegVon(2));
	await run(t.env, 'fare_put', { fare: payload({ beleg: 'blg-2' }) });
	assert.equal(t.store.korrekturen.filter(e => e.art === 'neu').length, 1, 'ohne KI-Preis kein Eintrag');
});

test('Löschen von KI- und Tabellenpreisen wird protokolliert, Handpreise nicht', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const ki = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }) });
	const tabelle = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'tabelle', dir: 'rueck', betrag: 80 }) });
	await run(t.env, 'fare_delete', { fare: ki.fare.id });
	await run(t.env, 'fare_delete', { fare: tabelle.fare.id });
	const eintraege = t.store.korrekturen.filter(e => e.art === 'geloescht');
	assert.equal(eintraege.length, 2);
	const [kiEintrag, tabEintrag] = eintraege;
	assert.equal(kiEintrag.preis, ki.fare.id);
	assert.equal(kiEintrag.feld, null);
	assert.equal(kiEintrag.nachher, null);
	assert.deepEqual(kiEintrag.vorher, { dir: 'hin', mode: 'bahn', betrag: 100, waehrung: 'EUR', geprueft: false });
	assert.equal(kiEintrag.herkunft, 'ki');
	assert.equal(kiEintrag.beleg, 'blg-1');
	assert.equal(kiEintrag.belegTyp, 'ticket');
	assert.equal(tabEintrag.preis, tabelle.fare.id);
	assert.equal(tabEintrag.herkunft, 'tabelle');
	assert.deepEqual(tabEintrag.vorher, { dir: 'rueck', mode: 'bahn', betrag: 80, waehrung: 'EUR', geprueft: false });
	const hand = await run(t.env, 'fare_put', { fare: payload({ dir: 'beide', betrag: 70 }) });
	await run(t.env, 'fare_delete', { fare: hand.fare.id });
	assert.equal(t.store.korrekturen.filter(e => e.art === 'geloescht').length, 2, 'Handpreis löst keinen Eintrag aus');
});

test('Belegänderungen an Belegen mit KI-Preis werden je Feld protokolliert', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }) });
	await run(t.env, 'receipt_update', { beleg: 'blg-1', typ: 'rechnung', summe: 150, waehrung: 'EUR' });
	const eintraege = t.store.korrekturen;
	assert.equal(eintraege.length, 2, 'waehrung unverändert → kein Eintrag');
	assert.deepEqual(eintraege.map(e => e.feld).sort(), ['summe', 'typ']);
	for (const e of eintraege) {
		assert.equal(e.art, 'beleg');
		assert.equal(e.beleg, 'blg-1');
		assert.equal(e.preis, null);
		assert.equal(e.herkunft, 'ki');
		assert.equal(e.belegTyp, 'ticket');
	}
	const typ = eintraege.find(e => e.feld === 'typ'), summe = eintraege.find(e => e.feld === 'summe');
	assert.deepEqual([typ.vorher, typ.nachher], ['ticket', 'rechnung']);
	assert.deepEqual([summe.vorher, summe.nachher], [100, 150]);
	await run(t.env, 'receipt_update', { beleg: 'blg-1', bezeichnung: 'Fahrkarten', anmerkung: 'Notiz', status: 'pruefen' });
	assert.equal(t.store.korrekturen.length, 2, 'bezeichnung, anmerkung und status bleiben außen vor');
});

test('Fehlt die Schule aus den Zuordnungsmerkmalen, entsteht ein Zuordnungseintrag', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }), zuordnung: { ort: 'Nirgendwo', land: 'DE' } });
	assert.equal(t.store.korrekturen.length, 1);
	const eintrag = t.store.korrekturen[0];
	assert.equal(eintrag.art, 'zuordnung');
	assert.equal(eintrag.beleg, 'blg-1');
	assert.equal(eintrag.preis, fare.id);
	assert.equal(eintrag.feld, 'school');
	assert.deepEqual(eintrag.vorher, { ort: 'Nirgendwo', land: 'DE' }, 'nur die mitgegebenen Merkmale');
	assert.equal(eintrag.nachher, null);
	assert.equal(eintrag.herkunft, 'ki');
	assert.equal(eintrag.belegTyp, 'ticket');
	await t.store.put('beleg', belegVon(2));
	await run(t.env, 'fare_put', { fare: payload({ beleg: 'blg-2', herkunft: 'ki' }), zuordnung: { ort: 'Start', land: 'DE' } });
	assert.equal(t.store.korrekturen.length, 1, 'Findet sich die Schule, kein Eintrag');
});

test('receipt_corrections zählt das Protokoll auf, begrenzt die Ausgabe und lehnt falsche Grenzen ab', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }) });
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 110 } });
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 120 } });
	await run(t.env, 'fare_put', { fare: { id: fare.id, von: 'Halt' } });
	await run(t.env, 'receipt_update', { beleg: 'blg-1', typ: 'rechnung' });
	await run(t.env, 'fare_put', { fare: payload({ dir: 'rueck', betrag: 60 }) });
	await run(t.env, 'fare_put', { fare: payload({ dir: 'beide', betrag: 40, herkunft: 'ki' }), zuordnung: { ort: 'Nirgendwo', land: 'DE' } });
	await run(t.env, 'fare_delete', { fare: fare.id });
	assert.equal(TOOLS.receipt_corrections.min, 'viewer');
	assert.equal(TOOLS.receipt_corrections.writes, false);
	const result = await run(t.env, 'receipt_corrections', {});
	assert.equal(result.anzahl, 7);
	assert.equal(result.eintraege.length, 7);
	assert.equal(result.eintraege[0].art, 'geloescht', 'neueste zuerst');
	assert.deepEqual(result.jeArt, { feld: 3, beleg: 1, neu: 1, zuordnung: 1, geloescht: 1 }, 'nur vorkommende Arten');
	assert.deepEqual(result.jeFeld[0], { feld: 'betrag', anzahl: 2 }, 'häufigstes zuerst');
	assert.deepEqual([...result.jeFeld].sort((a, b) => b.anzahl - a.anzahl || (a.feld < b.feld ? -1 : 1)), [
		{ feld: 'betrag', anzahl: 2 }, { feld: 'typ', anzahl: 1 }, { feld: 'von', anzahl: 1 }]);
	const kurz = await run(t.env, 'receipt_corrections', { limit: 2 });
	assert.equal(kurz.anzahl, 2);
	assert.deepEqual(kurz.eintraege.map(e => e.art), ['geloescht', 'zuordnung']);
	await assert.rejects(async () => run(t.env, 'receipt_corrections', { limit: 0 }));
	await assert.rejects(async () => run(t.env, 'receipt_corrections', { limit: 1001 }));
});

test('Das Protokoll führt keinen Freitext und keine Buchungsnummer', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki', notiz: 'Geheimnotiz alt' }), bookingNumber: 'BUCH 4711 GEHEIM' });
	await run(t.env, 'fare_put', { fare: { id: fare.id, betrag: 150, notiz: 'Geheimnotiz neu', besonderheitText: 'Auch geheim' } });
	await run(t.env, 'receipt_update', { beleg: 'blg-1', summe: 200, anmerkung: 'Geheime Anmerkung' });
	assert.equal(t.store.korrekturen.filter(e => e.art === 'feld').length, 1);
	assert.equal(t.store.korrekturen.filter(e => e.art === 'beleg').length, 1);
	const json = JSON.stringify(t.store.korrekturen);
	for (const stueck of ['Geheimnotiz', 'Auch geheim', 'Geheime Anmerkung', 'BUCH 4711', 'BUCH4711GEHEIM']) {
		assert.ok(!json.includes(stueck), `Protokoll enthält ${stueck}`);
	}
});

// ---------- Teil B: Vorausfüllen ----------

test('findeSchule findet den Schulnamen als Teiltreffer und bleibt bei mehreren mehrdeutig', () => {
	const schule = { id: 'sc-1', name: 'Doamna Stanca', place: 'Făgăraș', country: 'RO' };
	const treffer = findeSchule([schule], { name: 'Colegiul Doamna Stanca', ort: 'Fogarasch', land: 'RO' });
	assert.equal(treffer.school, schule);
	assert.equal(treffer.grund, 'Schulname');
	assert.equal(treffer.konfidenz, 0.7);
	const italien = findeSchule([schule], { name: 'Colegiul Doamna Stanca', ort: 'Fogarasch', land: 'IT' });
	assert.equal(italien.school, null);
	assert.equal(italien.grund, 'keine Schule in Fogarasch');
	const kurz = findeSchule([{ id: 'sc-2', name: 'Eco Parc', place: 'Irgendwo', country: 'DE' }], { name: 'Eco', ort: 'Fogarasch', land: 'DE' });
	assert.equal(kurz.school, null, 'Teiltreffer braucht mindestens 5 Buchstaben');
	assert.equal(kurz.grund, 'keine Schule in Fogarasch');
	const zwei = findeSchule([schule, { id: 'sc-3', name: 'Colegiul Doamna Stanca', place: 'Sibiu', country: 'RO' }], { name: 'Doamna Stanca', ort: 'Fogarasch', land: 'RO' });
	assert.equal(zwei.school, null);
	assert.equal(zwei.grund, 'Schulname mehrdeutig');
});

test('Zuordnungsmerkmale nehmen den Schulnamen an', async () => {
	const t = makeEnv();
	const { id: event } = await run(t.env, 'upsert_event', { id: 'ev-1', name: 'Woche', place: 'Ziel', lat: 50, lon: 10, arrivalDate: '2027-03-10', departureDate: '2027-03-15' });
	const { groups } = await run(t.env, 'import_groups', { event, rows: [{ schule: 'Doamna Stanca', ort: 'Făgăraș', land: 'RO', lat: 45.7, lon: 24.9, schueler: 3, begleitungen: 1 }] });
	const school = groups[0].school;
	await t.store.put('beleg', belegVon(1));
	const { fare } = await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }), zuordnung: { schule: 'Colegiul Doamna Stanca', ort: 'Fogarasch', land: 'RO' } });
	assert.equal(fare.school, school);
	assert.equal(fare.felder.school.konfidenz, 0.7);
});

test('Geschwisterpreise übernehmen Schule und Ziel desselben Belegs', async () => {
	const t = await setup();
	await t.store.put('beleg', belegVon(1));
	await t.store.put('beleg', belegVon(2));
	const p1 = (await run(t.env, 'fare_put', { fare: payload({ herkunft: 'ki' }) })).fare;
	const p2 = (await run(t.env, 'fare_put', { fare: payload({ dir: 'rueck', betrag: 90, herkunft: 'ki' }) })).fare;
	const fremd = (await run(t.env, 'fare_put', { fare: payload({ beleg: 'blg-2', herkunft: 'ki' }) })).fare;
	// Ein geprüfter Preis ohne Schule lässt sich nur direkt anlegen (geprüft verlangt Schule).
	await t.store.put('belegpreis', {
		...structuredClone((await preise(t)).find(p => p.id === p1.id)),
		id: 'bp-geprueft', geprueft: true, school: null, event: null, ziel: null, km: null, betragEur: null, proPersonEur: null, buchungHash: null
	});
	const ziel = { name: 'Ziel', lat: 50, lon: 10 };
	await run(t.env, 'fare_put', { fare: payload({ school: t.school, event: t.event, ziel, betrag: 80, herkunft: 'ki' }) });
	const alle = await preise(t);
	for (const alt of [p1, p2]) {
		const neu = alle.find(p => p.id === alt.id);
		assert.equal(neu.school, t.school, 'Schule des Geschwisterpreises');
		assert.equal(neu.event, t.event);
		assert.deepEqual(neu.ziel, ziel);
		assert.deepEqual(neu.felder.school, { fundstelle: 'wie ein anderer Preis dieses Belegs', konfidenz: 0.9 });
		assert.equal(neu.km, calc.haversine({ lat: 52, lon: 13 }, ziel), 'Luftlinie ist aktuell');
		assert.ok(!neu.hinweise.some(hinweis => hinweis.startsWith('Schule nicht zugeordnet') || hinweis.startsWith('Zielort nicht zugeordnet')), 'Hinweise sind aktuell');
	}
	const geprueft = alle.find(p => p.id === 'bp-geprueft');
	assert.equal(geprueft.school, null, 'geprüfte Preise bleiben unberührt');
	assert.equal(geprueft.ziel, null);
	assert.equal(geprueft.km, null);
	assert.equal(geprueft.felder.school, undefined);
	assert.equal(alle.find(p => p.id === fremd.id).school, null, 'Preise anderer Belege bleiben unberührt');
	assert.ok(!t.store.korrekturen.some(e => [p1.id, p2.id].includes(e.preis)), 'Übernahme erzeugt kein Protokoll');
});
