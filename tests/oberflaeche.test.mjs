import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../reiserouten-toolkit.html', import.meta.url), 'utf8');
const rein = html.match(/\/\* REIN-START \*\/([\s\S]*?)\/\* REIN-END \*\//);
const funcs = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return {eventOrder, neighborEvent, eventBudget}; })()`);
const events = [
 {id:'b',name:'Beta',arrivalDate:'2027-09-01'}, {id:'a',name:'Alpha',arrivalDate:'2027-09-01'},
 {id:'c',name:'Gamma',arrivalDate:'2027-09-03'}
];

test('Begriffe in Anwendung, Server, MCP und Dokumentation', () => {
 for (const file of ['reiserouten-toolkit.html', ...fs.readdirSync('supabase/functions/_shared/reise').filter(x=>x.endsWith('.ts')).map(x=>'supabase/functions/_shared/reise/'+x), ...fs.readdirSync('supabase/functions/_shared/reise/config').map(x=>'supabase/functions/_shared/reise/config/'+x), 'mcp/server.mjs','README.md']) {
  assert.doesNotMatch(fs.readFileSync(file,'utf8'), /Schulwoche/, file);
 }
 for (const word of ['Projektwochen','Neue Projektwoche','Green Travel','Non-Green Travel','Alle Projektwochen','GT','NGT']) assert.ok(html.includes(word), word);
 for (const word of ['Summe grün','Summe nicht grün','"G"','"NG"']) assert.ok(!html.includes(word), word);
});
test('eventOrder sortiert stabil nach Datum und Namen und verändert Eingabe nicht',()=>{
 const original=events.map(e=>e.id); assert.deepEqual(funcs.eventOrder(events).map(e=>e.id),['a','b','c']); assert.deepEqual(events.map(e=>e.id),original);
});
test('neighborEvent umläuft in beide Richtungen und behandelt unbekannte und leere Listen',()=>{
 assert.equal(funcs.neighborEvent(events,'a',-1),'c'); assert.equal(funcs.neighborEvent(events,'c',1),'a'); assert.equal(funcs.neighborEvent(events,'x',1),'a'); assert.equal(funcs.neighborEvent([events[0]],'b',1),'b'); assert.equal(funcs.neighborEvent([],'x',1),null);
});
test('eventBudget summiert nur Budgets der angefragten Projektwoche',()=>{
 const groups=[{event:'e',budget:{green:10,nonGreen:20,programYear:2027,at:'2027-01-01'}},{event:'e',budget:{green:5,nonGreen:7,programYear:2028,at:'2028-01-01'}},{event:'e'}, {event:'other',budget:{green:99,nonGreen:99}}];
 assert.deepEqual(JSON.parse(JSON.stringify(funcs.eventBudget(groups,'e'))),{green:15,nonGreen:27,counted:2,total:3,programYear:2028,at:'2028-01-01'});
});
test('Ansicht, Karte und Seitenskripte erfüllen den Oberflächenvertrag',()=>{
 const view=html.slice(html.indexOf('function viewWochen'),html.indexOf('\nfunction ',html.indexOf('function viewWochen')+10));
 assert.match(view,/Green Travel/); assert.match(view,/Non-Green Travel/); assert.match(view,/eventBudget\(/);
 for(const act of ['mapPrev','mapNext','mapAll']) assert.ok(html.includes(`data-act="${act}"`),act);
 assert.ok(html.includes('Vorherige Projektwoche')); assert.ok(html.includes('Nächste Projektwoche')); assert.match(html,/aria-pressed/); assert.match(html,/\.leaflet-tile-pane[^}]*grayscale\(/s); assert.match(html,/tile\.openstreetmap\.org/);
 for(const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) assert.doesNotThrow(()=>new vm.Script(m[1]));
});

test('budgetOpen sortiert offene Wochen und gibt jede Kennung nur einmal zurück', () => {
 const budgetOpen = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return budgetOpen; })()`);
 const groups = [{ event: 'c', budget: null }, { event: 'a', budget: { green: 0 } }, { event: 'b' }, { event: 'c' }, { event: 'd', budget: {} }];
 assert.deepEqual(Array.from(budgetOpen(groups)), ['b', 'c']);
 assert.deepEqual(Array.from(budgetOpen([])), []);
});

test('Wochenliste hat eine Zeile pro Woche, Budgetaktion und Hinweis zur KI', () => {
 const start = html.indexOf('function viewWochen');
 const view = html.slice(start, html.indexOf('\nfunction ', start + 10));
 assert.ok(view.includes('class="list weeks"'));
 assert.doesNotMatch(view, /rowspan/);
 assert.ok(html.includes('data-act="evBudget"'));
 assert.match(html, /table\.list\.weeks td\s*\{[^}]*vertical-align\s*:\s*middle/);
 assert.ok(html.includes('Die Berechnung nutzt keine KI'));
});

test('Quellenansicht nennt die KI-Recherche und den Schalter in der Shell', () => {
 const start = html.indexOf('function viewQuellen');
 const view = html.slice(start, html.indexOf('\nfunction ', start + 10));
 assert.ok(view.includes('KI-Recherche (Shell)'));
 assert.ok(view.includes('Schalter in der Shell'));
});

test('runView fasst Aufrufe je Schule und Werkzeug zusammen', () => {
 const runView = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return runView; })()`);
 const tools = [
   { id: 'unused', order: 5 }, { id: 'waiting', order: 4 }, { id: 'done', order: 2 },
   { id: 'skipped', order: 3 }, { id: 'failed', order: 1 }
 ];
 const groups = [{ id: 'a', name: 'Schule A' }, { id: 'b', name: 'Schule B' }];
 let id = 0;
 const entry = (provider, state, fields = {}) => ({ id: ++id, group: 'a', provider, state, ms: 0, costCents: 0, ...fields });
 const rows = runView([
   entry('done', 'gestartet'), entry('done', 'cache', { ms: 10 }), entry('done', 'ok', { ms: 30, cached: true }),
   entry('done', 'gestartet'), entry('done', 'leer', { ms: 1170, costCents: 20 }),
   entry('waiting', 'gestartet'),
   entry('skipped', 'gestartet'), entry('skipped', 'uebersprungen'),
   entry('failed', 'gestartet'), entry('failed', 'fehler'), entry('failed', 'gestartet')
 ], groups, tools);
 assert.deepEqual(Array.from(rows, row => row.state), ['Fehler', 'wartet']);
 assert.deepEqual(Array.from(rows[0].tools, tool => [tool.id, tool.state]), [
   ['failed', 'Fehler'], ['done', 'fertig'], ['skipped', 'übersprungen'], ['waiting', 'läuft'], ['unused', 'wartet']
 ]);
 assert.ok(rows[1].tools.every(tool => tool.state === 'wartet'));
 const done = rows[0].tools[1];
 assert.deepEqual([done.count, done.cached, done.ms, done.costCents], [2, 1, 1200, 20]);
 assert.deepEqual(Array.from(done.calls, call => call.state), ['ok', 'leer']);
});

test('priceLabel nutzt Werkzeugnamen, Rechtsstatus und Stand', () => {
 const priceLabel = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return priceLabel; })()`);
 const tools = ['offiziell', 'inoffiziell', 'grauzone', 'partnervertrag', 'intern'].map(legal => ({ id: legal, legal, name: 'Werkzeug ' + legal }));
 const price = { source: 'Alte Quelle', at: '2027-03-11T10:02:00Z' };
 for (const [status, tool, kind] of [
   ['schaetzung', 'intern', 'Schätzung'], ['ki', 'offiziell', 'Schätzung'], ['manuell', 'intern', 'von Hand'],
   ['abgefragt', 'offiziell', 'offiziell'], ['hochgerechnet', 'partnervertrag', 'offiziell'], ['abgefragt', 'intern', 'offiziell'],
   ['abgefragt', 'inoffiziell', 'inoffiziell'], ['hochgerechnet', 'grauzone', 'inoffiziell'], ['abgefragt', undefined, 'Status unbekannt']
 ]) {
   const label = priceLabel({ ...price, status, tool }, tools), name = tool ? 'Werkzeug ' + tool : price.source;
   assert.deepEqual([label.tool, label.kind, label.text], [name, kind, name + ' · ' + kind + ' · Stand 11.03.27 11:02']);
 }
});

test('Werkzeugaktionen und Protokoll verwenden die Serveraktionen', () => {
 for (const act of ['toolSwitch', 'toolTest', 'toolTestGo', 'toolEvent', 'logDetail', 'runOpen', 'toolOnly']) {
   assert.ok(html.includes(`data-act="${act}"`), act);
 }
 for (const action of ['run_log', 'log_detail', 'runs', 'provider_run']) {
   assert.ok(html.includes(`run("${action}"`), action);
 }
});

test('Trotzdem wählen hat keine Hervorhebung', () => {
 const template = html.match(/<button[^\n]*Trotzdem wählen[^\n]*<\/button>/)?.[0];
 assert.ok(template);
 assert.doesNotMatch(template, /o\.selected\s*\?\s*""\s*:\s*" primary"/);
});

test('Preisangaben führen Werkzeug, Status und Stand nur einmal auf', () => {
 const priceText = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return priceText; })()`);
 const tools = [{ id: 'formel', name: 'Eigene Berechnung', legal: 'intern' }];
 const price = { tool: 'formel', status: 'schaetzung', at: '2027-03-11T10:02:00Z' };
 const label = 'Eigene Berechnung · Schätzung · Stand 11.03.27 11:02';
 assert.equal(priceText({ ...price, source: 'Eigene Berechnung' }, tools), label);
 assert.equal(priceText({ ...price, source: 'Preisregel' }, tools), label + ' · Quelle: Preisregel');
 assert.equal(priceText({ ...price, tool: undefined, source: 'Alte Quelle' }, tools), 'Alte Quelle · Schätzung · Stand 11.03.27 11:02');
});

const belegFunktion = (name) => vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return ${name}; })()`, {
 crypto: globalThis.crypto,
 esc:value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
});

test('belegArt unterscheidet unterstützte Dateitypen und unbekannte Dateien', () => {
 const belegArt = belegFunktion('belegArt');
 for (const [name, type, art] of [
  ['beleg.pdf', '', 'pdf'], ['foto.JPG', '', 'bild'], ['scan', 'image/png', 'bild'],
  ['nachricht.eml', '', 'email'], ['preise.xlsx', '', 'excel'], ['preise.csv', '', 'excel'],
  ['setup.exe', '', 'sonstig']
 ]) assert.equal(belegArt(name, type), art, name);
});

test('sha256Hex berechnet die Prüfsumme im Browser aus den Dateibytes', async () => {
 const sha256Hex = belegFunktion('sha256Hex');
 assert.equal(await sha256Hex(new TextEncoder().encode('abc').buffer),
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('fareFromForm trennt die Buchungsnummer und wandelt Dezimal- und Leerfelder um', () => {
 const fareFromForm = belegFunktion('fareFromForm');
 const { fare, bookingNumber } = fareFromForm({
  beleg: 'blg-1', id: 'bp-1', school: 'sc-1', event: '', dir: 'beide', mode: 'bahn',
  von: 'Start', nach: 'Ziel', betrag: '84,50', waehrung: 'ron', kurs: '5,3493',
  jugendliche: '3', erwachsene: '1', tarif: '', gruppentarif: '', buchungsdatum: '',
  reisedatum: '2027-03-11', bookingNumber: ' ABC 123 ', seite: '', notiz: '',
  zielName: 'Ziel', zielLat: '47,5', zielLon: '19,04'
 });
 assert.deepEqual([fare.id, fare.beleg, fare.event, fare.seite, fare.gruppentarif, fare.buchungsdatum],
  ['bp-1', 'blg-1', null, null, null, null]);
 assert.deepEqual([fare.betrag, fare.waehrung, fare.kurs, fare.jugendliche, fare.erwachsene],
  [84.5, 'RON', 5.3493, 3, 1]);
 assert.deepEqual(JSON.parse(JSON.stringify(fare.ziel)), { name:'Ziel', lat:47.5, lon:19.04 });
 assert.equal(bookingNumber, 'ABC 123');
 assert.ok(!Object.hasOwn(fare, 'bookingNumber'));
 assert.ok(!Object.hasOwn(fareFromForm({ event:'ev-1' }).fare, 'ziel'));
});

test('Belegzeile zeigt Preis, Spanne, Stichprobe und Stand getrennt vom wirksamen Preis', () => {
 const belegLine = belegFunktion('belegLine');
 const price = {
  status:'beleg', perPerson:84, note:'Spanne 62,00–97,50 € je Person (25.–75. Perzentil)',
  source:'Belege: 7 Belege ab 2023 (Relation)', at:'2027-03-11T10:02:00Z'
 };
 assert.equal(belegLine(price), 'Belege: 84,00 € je Person · Spanne 62,00–97,50 € · 7 Belege ab 2023 (Relation) · Stand 11.03.27 11:02');
 const option = html.slice(html.indexOf('function optionCard'), html.indexOf('function schoolComparison'));
 assert.match(option, /\.prices\.find\([^\n]+status === "beleg"/);
 assert.match(option, /esc\(belegLine\(/);
});

test('priceLabel unterscheidet Belegpreise und Tarifregeln', () => {
 const priceLabel = belegFunktion('priceLabel');
 assert.equal(priceLabel({ status:'beleg' }, []).kind, 'aus Belegen');
 assert.equal(priceLabel({ status:'tarif' }, []).kind, 'Tarifregel');
});

test('Belege senden Dateien nur über den signierten Upload und zeigen gespeicherte Originale', () => {
 assert.match(html, /href="#\/belege"/);
 for (const act of ['belegDrop', 'belegOrdner', 'belegTabelle', 'belegVorlage', 'belegOeffnen',
  'belegDelete', 'fareNew', 'fareDelete']) {
  assert.ok(html.includes(`data-act="${act}"`), act);
 }
 for (const action of ['receipt_upload', 'receipt_add', 'receipt_file', 'receipt_import', 'fare_put', 'receipts', 'receipt_stats']) {
  assert.ok(html.includes(`run("${action}"`), action);
 }
 assert.match(html, /run\("receipt_add",\s*\{\s*sha256,\s*art,\s*run:\s*\w+\s*\}/);
 const ablage = html.slice(html.indexOf('async function belegAblegen('), html.indexOf('async function importiereBelegtabelle('));
 const upload = ablage.indexOf('HOST.upload(');
 assert.ok(upload > ablage.indexOf('run("receipt_upload"') && upload < ablage.indexOf('run("receipt_add"'));
 assert.match(html, /HOST\.file\(/);
 assert.match(html, /run\("receipt_import",\s*\{\s*beleg:\s*id(?:,\s*run:\s*\w+)?\s*\}/);
 assert.doesNotMatch(html, /ui\.belegFiles|Original in dieser Sitzung geladen/);
});

test('fareFromKi übernimmt feste Preisfelder ungeprüft und trennt die Buchungsnummer ab', () => {
 const fareFromKi = belegFunktion('fareFromKi');
 const input = {
  richtung:'rueck', verkehrsmittel:'bahn', von:'Berlin', nach:'Prag', betrag:245.5, waehrung:'EUR',
  jugendliche:8, erwachsene:2, tarif:'Gruppe', gruppentarif:true, buchungsdatum:null, reisedatum:'2027-06-02',
  buchungsnummer:'TEST-123', seite:2, felder:{ betrag:{ fundstelle:'Seite 2, Summe', konfidenz:0.95 } },
  geprueft:true, passagiere:['Feld außerhalb des Schemas']
 };
 const output = JSON.parse(JSON.stringify(fareFromKi(input, 'blg-test')));
 assert.deepEqual(output, {
  fare:{
   beleg:'blg-test', dir:'rueck', mode:'bahn', von:'Berlin', nach:'Prag', betrag:245.5, waehrung:'EUR',
   jugendliche:8, erwachsene:2, tarif:'Gruppe', gruppentarif:true, buchungsdatum:null, reisedatum:'2027-06-02',
   seite:2, herkunft:'ki', geprueft:false, felder:input.felder, route:'', besonderheit:null, besonderheitText:''
  },
  bookingNumber:'TEST-123'
 });
 assert.ok(!Object.hasOwn(fareFromKi({ ...input, buchungsnummer:null }, 'blg-test'), 'bookingNumber'));
});

test('Originalbeleg geht erst nach ausdrücklicher Bestätigung an die feste KI-Aufgabe', () => {
 for (const act of ['belegKi', 'belegKiGo']) assert.ok(html.includes(`data-act="${act}"`), act);
 const senden = html.slice(html.indexOf('async function belegKiSenden('), html.indexOf('function belegFormValues('));
 assert.match(senden, /HOST\.ki\("reise\.beleg",\s*\{\s*beleg\s*\},\s*again\)/);
 assert.doesNotMatch(senden, /btoa\(|Base64|arrayBuffer\(/);
 assert.match(html, /ungeschwärzt an/);
 assert.match(html, /Reisedatum fehlt/);
});

test('fareFromKi ergänzt fehlende Personen und Währung mit einem Prüfhinweis', () => {
 const fareFromKi = belegFunktion('fareFromKi');
 const felder = {
  jugendliche:{ fundstelle:'Seite 1', konfidenz:0.7 },
  erwachsene:{ fundstelle:'Seite 2', konfidenz:0.9 },
  waehrung:{ fundstelle:'Seite 3', konfidenz:0.8 }
 };
 const pruefen = { fundstelle:'nicht im Beleg – bitte prüfen', konfidenz:0 };
 const fehlend = fareFromKi({ jugendliche:null, erwachsene:null, waehrung:null, felder }, 'blg-1', 'RON').fare;
 assert.deepEqual([fehlend.jugendliche, fehlend.erwachsene, fehlend.waehrung], [0, 1, 'RON']);
 assert.deepEqual(JSON.parse(JSON.stringify(fehlend.felder)), { jugendliche:pruefen, erwachsene:pruefen, waehrung:pruefen });
 const einzeln = fareFromKi({ jugendliche:null, erwachsene:2, felder }, 'blg-1').fare;
 assert.deepEqual([einzeln.jugendliche, einzeln.erwachsene, einzeln.waehrung], [0, 2, 'EUR']);
 assert.equal(einzeln.felder.jugendliche.konfidenz, 0);
 assert.equal(einzeln.felder.erwachsene.konfidenz, 0.9);
 const nullSumme = fareFromKi({ jugendliche:0, erwachsene:0, waehrung:'EUR', felder }, 'blg-1', 'RON').fare;
 assert.deepEqual([nullSumme.jugendliche, nullSumme.erwachsene, nullSumme.waehrung], [0, 1, 'EUR']);
 assert.equal(nullSumme.felder.jugendliche.konfidenz, 0.7);
 assert.equal(nullSumme.felder.erwachsene.konfidenz, 0);
 assert.equal(nullSumme.felder.waehrung.konfidenz, 0.8);
 assert.equal(felder.erwachsene.konfidenz, 0.9);
 assert.match(html, /fareFromKi\(preis, beleg, result\.waehrung\)/);
});

test('Belegauswertung beugt Preise und Belege und zeigt Ausreißer in Euro je Person', () => {
 const source = html.slice(html.indexOf('function belegAuswertung(){'), html.indexOf('function viewBelege(){'));
 const price = { id:'bp-1', beleg:'blg-1', geprueft:true, proPersonEur:500, reisedatum:'2027-03-11' };
 const ui = { belegStats:{ geprueft:1, laender:[], relationen:[], vorlauf:[], ausreisser:['bp-1'] }, belege:{ preise:[price] } };
 const render = vm.runInNewContext(`(() => { ${rein[1]} ${source}; return belegAuswertung; })()`, {
  ui, esc:String, fareById:() => price, belegById:() => ({ bezeichnung:'Test' }),
  belegTeiltabelle:() => '', belegAuswertungSchalter:() => '', belegSchule:() => undefined, dmy:() => '11.03.2027', eur:n => n + ' €'
 });
 assert.match(render(), /1 geprüfter Preis aus 1 Beleg<\/h2>/);
 assert.match(render(), /500,00 € je Person/);
 ui.belegStats.geprueft = 6;
 assert.match(render(), /6 geprüfte Preise aus 1 Beleg<\/h2>/);
 ui.belege.preise.push({ ...price, id:'bp-2', beleg:'blg-2' });
 assert.match(render(), /6 geprüfte Preise aus 2 Belegen<\/h2>/);
});

test('Tabellen der Belegansicht ziehen Zellen und Köpfe mit gleichem Innenabstand ein', () => {
 assert.match(html, /<table class="list receipt-rows">/);
 assert.match(html, /table\.list th,\s*table\.list\.receipt-rows td\s*\{[^}]*padding:\s*8px/);
});

test('belegKiMoeglich prüft gespeicherten Medientyp und die Größenlimits für PDF und Bild', () => {
 const moeglich = belegFunktion('belegKiMoeglich');
 assert.equal(moeglich({ datei:null }), false);
 for (const [media, bytes, expected] of [
  ['application/pdf', 11534336, true], ['application/pdf', 11534337, false],
  ['image/png', 7e6, true], ['image/jpeg', 7e6 + 1, false], ['image/webp', 1, true],
  ['image/heic', 300, false], ['text/csv', 400, false], ['application/pdf', 0, false]
 ]) assert.equal(moeglich({ datei:{ media, bytes } }), expected, media + ' ' + bytes);
});

test('Schulname in Belegen unterscheidet gleichnamige Schulen durch Ort und Land', () => {
 const label = belegFunktion('schulName');
 assert.equal(label({ name:'Schule A', place:'Łódź', country:'PL' }), 'Schule A – Łódź (PL)');
 assert.equal(label({ name:'Schule A', place:'Kraków', country:'PL' }), 'Schule A – Kraków (PL)');
});

test('Belegoberfläche bietet Sammellauf, Sammelübernahme und vorläufige Auswertung', () => {
 for (const act of ['belegKiAlle', 'belegVorlaeufig']) assert.ok(html.includes(`data-act="${act}"`), act);
 assert.match(html, /run\("fares_accept"/);
 assert.match(html, /run\("receipt_stats",\s*\{\s*vorlaeufig:/);
 assert.match(html, /Vorläufig: enthält/);
 assert.match(html, /Teilnahmebeiträge von/);
});

test('Sammellauf verwendet denselben einfachen KI-Aufruf wie automatisches Lesen', () => {
 const start = html.indexOf('async function belegKiSammellauf(');
 const end = html.indexOf('function schalteBelegVorlaeufig(', start);
 assert.match(html.slice(start, end), /for\s*\([\s\S]*?await leseBelegEinmal\(/);
 const auto = html.slice(html.indexOf('async function belegAblegen('), html.indexOf('async function importiereBelegtabelle('));
 assert.match(auto, /await leseBelegEinmal\(/);
 const lesen = html.slice(html.indexOf('async function leseBelegEinmal('), html.indexOf('async function belegKiSammellauf('));
 assert.equal([...lesen.matchAll(/HOST\.ki\(/g)].length, 1);
 assert.match(lesen, /HOST\.ki\("reise\.beleg", \{ beleg \}\)/);
});

test('Bestätigungsdialog des Sammellaufs verwendet Einzahl und Mehrzahl', () => {
 const source = html.slice(html.indexOf('function belegKiAlleDialog(){'), html.indexOf('function belegKiSammelPanel(){'));
 let count = 1, content;
 const open = vm.runInNewContext(`(() => { ${source}; return belegKiAlleDialog; })()`, {
  BELEG_KI_LAUFLIMIT:20, esc:String, belegKiDaten:() => '', belegKiCent:String,
  belegKiUngelesen:() => Array.from({ length:count }, (_, id) => ({ id })),
  belegKiStatus:() => ({ moeglich:true, name:'Testmodell', maxCents:2 }),
  dialog:value => { content = value; }
 });
 open();
 assert.match(content, /1 Beleg, höchstens\s+2 ct/);
 count = 7;
 open();
 assert.match(content, /7 Belege, zusammen höchstens\s+14 ct/);
});

test('Belegformular zeigt unter Projektwoche die Fundstelle des historischen Zielorts', () => {
 const helpers = ['belegSelect', 'belegInput', 'belegField', 'belegKonfidenz', 'fareForm'].map(name => {
  const start = html.indexOf(`function ${name}(`);
  return html.slice(start, html.indexOf('\nfunction ', start + 1));
 }).join('\n');
 const render = vm.runInNewContext(`(() => { ${rein[1]} ${helpers}; return fareForm; })()`, {
  esc:value => String(value ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  D:{ schools:[], events:[] }, ev:() => undefined, canEdit:() => false,
  belegBerechnet:() => '', DIR:{}, BELEG_MODE:{}, BELEG_BESONDERHEIT:{}, BELEG_KONFIDENZ_MIN:0.8
 });
 const content = render({ event:null, betrag:1461.86, kurs:0.92, kursQuelle:'von Hand', ziel:{ name:'Ziel', lat:50, lon:10 },
  felder:{ event:{ fundstelle:'Ort wie Projektwoche <West>, anderes Jahr', konfidenz:0.8 } } }, { id:'blg-1' });
 assert.match(content, /Projektwoche<\/span><select data-f="event">[\s\S]*?<\/select><span class="src">\s*Ort wie Projektwoche &lt;West&gt;, anderes Jahr · 80 %/);
 assert.match(content, /data-f="betrag" value="1461,86"/);
 assert.match(content, /data-f="kurs" value="0,92"/);
 assert.match(html, /belegGeldEingabe\(beleg\.summe\)/);
 for (const eingabe of ['1461,86', '1461.86']) {
  assert.equal(belegFunktion('fareFromForm')({ betrag:eingabe }).fare.betrag, 1461.86);
 }
});

test('Verarbeitung zeigt alle Zustände mit Wort und Zeichen und benennt den ersten Fehler', () => {
 const belegZeile = belegFunktion('belegZeile');
 for (const [zustand, wort, zeichen] of [
  ['hochladen', 'lädt hoch …', '↻'], ['dateipruefung', 'wird geprüft …', '↻'], ['lesen', 'wird gelesen …', '↻'],
  ['fehler', 'Fehler', '!'], ['pruefen', 'Braucht Korrektur', '!'], ['ungelesen', 'ungelesen', '·'],
  ['erledigt', 'erledigt', '✓'], ['verworfen', 'verworfen', '–']
 ]) {
  const r = belegZeile({ zustand, datei:{}, lesefehler:'Datei nicht lesbar' }, []);
  assert.deepEqual([r.wort, r.zeichen], [wort, zeichen]);
  assert.ok(r.klasse);
 }
 assert.equal(belegZeile({ zustand:'fehler', lesefehler:'Datei nicht lesbar' }, []).info, 'Datei nicht lesbar');
 assert.equal(belegZeile({ zustand:'pruefen' }, [{ hinweise:['Zielort fehlt'] }]).info, 'Zielort fehlt');
 assert.match(belegZeile({ zustand:'erledigt', summe:1461.86, waehrung:'EUR' }, [{}, {}]).info, /2 Preise · 1\.461,86 €/);
});

test('Verarbeitung bietet bei einem ungelesenen Beleg ohne Datei erneutes Ablegen an', () => {
 const zeile = belegFunktion('belegZeile')({ zustand:'ungelesen' });
 assert.deepEqual([zeile.wort, zeile.klasse, zeile.info], ['Datei fehlt', 'neutral', 'erneut ablegen']);
});

test('Automatisches Lesen braucht Zustimmung, verfügbare KI und eine geeignete Datei', () => {
 const moeglich = belegFunktion('belegAutoMoeglich');
 const beleg = { zustand:'ungelesen', datei:{ media:'application/pdf', bytes:400 } };
 assert.equal(moeglich(beleg), false);
 assert.equal(moeglich(beleg, false, true), false);
 assert.equal(moeglich(beleg, true, false), false);
 assert.equal(moeglich(beleg, true, true), true);
 assert.equal(moeglich({ ...beleg, zustand:'verworfen' }, true, true), false);
 assert.equal(moeglich({ ...beleg, datei:{ media:'text/csv', bytes:400 } }, true, true), false);
});

test('Korrekturansicht hat eine direkte Route und ersetzt alte Prüflistenaktionen', () => {
 for (const act of ['belegOeffnen', 'belegErledigt', 'belegSpeichern', 'belegAuto', 'belegDateiLoeschen']) {
  assert.ok(html.includes(`data-act="${act}"`), act);
 }
 for (const action of ['receipt_resolve', 'receipt_file_delete']) assert.ok(html.includes(`run("${action}"`), action);
 assert.match(html, /go\("belege", id\)/);
 assert.match(html, /belegKorrektur\(/);
 assert.doesNotMatch(html, /function belegPruefliste\(|Alle Belege|data-act="fareShowChecked"/);
});

const diagrammPunkte = [
 { id:'p1', beleg:'b1', school:'s1', schulLabel:'Schule <West> – Stadt (DE)', ziel:'Ziel', land:'DE',
  mode:'bahn', km:100, preis:5, satz:0.05, anteil:0.5, reisedatum:'2026-01-01', geprueft:true },
 { id:'p2', beleg:'b2', land:'DE', mode:'bahn', km:200, preis:20, satz:0.1, anteil:1, geprueft:true },
 { id:'p3', beleg:'b2', land:'DE', mode:'bahn', km:300, preis:45, satz:0.15, anteil:1.5, geprueft:false },
 { id:'p4', beleg:'b2', land:'DE', mode:'bahn', km:400, preis:160, satz:0.4, anteil:2, ausreisser:true, geprueft:true }
];
const diagrammBudget = { stufen:[
 { vonKm:10, bisKm:99, green:56, nonGreen:28 },
 { vonKm:100, bisKm:499, green:285, nonGreen:211 },
 { vonKm:500, bisKm:null, green:417, nonGreen:309 }
] };

test('Diagrammskala bildet Null, Mitte und Maximum ab und liefert wenige runde Achsenmarken', () => {
 const skala = belegFunktion('skala'), ticks = belegFunktion('ticks');
 const x = skala(10, 20, 120), y = skala(10, 120, 20);
 assert.deepEqual([x(0), x(5), x(10), y(5)], [20, 70, 120, 70]);
 assert.deepEqual(Array.from(ticks(10, 5)), [0, 2, 4, 6, 8, 10]);
 assert.deepEqual(Array.from(ticks(0.3, 3)), [0, 0.1, 0.2, 0.3]);
});

test('Streudiagramm zeigt alle Marken, jede Budgetstufe und maskiert Daten', () => {
 const svg = belegFunktion('chartStreu')(diagrammPunkte, diagrammBudget);
 assert.match(svg, /<svg[^>]*viewBox="0 0 960 \d+"[^>]*width="100%"[^>]*role="img"[^>]*aria-label=/);
 assert.equal((svg.match(/data-act="punktOeffnen"/g) ?? []).length, diagrammPunkte.length);
 for (const name of ['green', 'nonGreen']) {
  const path = svg.match(new RegExp(`data-budget="${name}" d="([^"]+)"`))[1];
  // Die Achse richtet sich nach den Daten (bis 400 km): das Band ab 500 km liegt außerhalb.
  assert.equal((path.match(/H/g) ?? []).length, 2);
 }
 assert.match(svg, /class="chart-punkt mode-bahn ausreisser"[^>]*>[\s\S]*?class="chart-mark"[^>]*fill="none"/);
 assert.match(svg, /class="chart-punkt mode-bahn ungeprueft"/);
 assert.match(svg, /Schule &lt;West&gt;/);
 assert.doesNotMatch(svg, /Schule <West>/);
 assert.equal((svg.match(/>Ausreißer<\/text>/g) ?? []).length, 1);
 assert.match(svg, /Budget Green Travel/);
 assert.match(svg, /Budget Non-Green/);
});

test('Streudiagramm richtet die Entfernungsachse nach den Daten, nicht nach dem letzten Budgetband', () => {
 const chartStreu = belegFunktion('chartStreu');
 const achse = svg => Array.from(svg.matchAll(/class="chart-achse" text-anchor="middle"[^>]*>([^<]+)</g), m => m[1]);
 const stufen = (svg, name) => (svg.match(new RegExp(`data-budget="${name}" d="([^"]+)"`))[1].match(/H/g) ?? []).length;
 const nah = chartStreu(diagrammPunkte, diagrammBudget);
 assert.deepEqual(achse(nah), ['0', '100', '200', '300', '400']);
 // Der weiteste Punkt liegt nahe am rechten Rand der Zeichenfläche (795), nicht im linken Viertel.
 const weitester = Math.max(...Array.from(nah.matchAll(/class="chart-punkt[^"]*" transform="translate\(([\d.]+) /g), m => Number(m[1])));
 assert.ok(weitester > 700, `weitester Punkt bei x=${weitester}`);
 const weit = chartStreu([...diagrammPunkte, { id:'p5', beleg:'b3', land:'BG', mode:'fernbus', km:1700, preis:90, satz:0.05, anteil:0.4, geprueft:true }], diagrammBudget);
 assert.equal(stufen(weit, 'green'), 3);
 assert.equal(achse(weit).at(-1), '1.500');
});

test('Satzdiagramm platziert den Median ohne Ausreißer und beschriftet die Formel', () => {
 const svg = belegFunktion('chartSatz')(diagrammPunkte, [
  {mode:'bahn', land:'DE', formelSatzJeKm:0.12}, {mode:'bahn', land:'FR', formelSatzJeKm:0.18}
 ]);
 assert.match(svg, /data-median="0\.1" x1="257"[^>]*x2="257"/);
 assert.match(svg, /Median 0,100 €\/km · 4 Preise/);
 assert.match(svg, /data-formel="0\.15"/);
 assert.match(svg, />Formel<\/text>/);
});

test('Budgetdiagramm markiert 100 Prozent und sortiert die Länder nach dem Median', () => {
 const punkte = [...diagrammPunkte.map(p => ({ ...p, land:'DE' })), { ...diagrammPunkte[0], id:'fr', land:'FR', anteil:1.75 }];
 const svg = belegFunktion('chartBudget')(punkte);
 assert.match(svg, /data-budgetgrenze="100" x1="410"[^>]*x2="410"/);
 assert.match(svg, /Budgetobergrenze/);
 assert.match(svg, /2 von 4 über Budget/);
 assert.ok(svg.indexOf('>FR</text>') < svg.indexOf('>DE</text>'));
});

test('Diagramme weisen bei weniger als drei nutzbaren Punkten auf die Mindestzahl hin', () => {
 const klein = diagrammPunkte.slice(0, 2);
 const args = [
  ['chartStreu', klein, diagrammBudget],
  ['chartSatz', [...klein, { ...diagrammPunkte[2], satz:null }], []],
  ['chartBudget', [...klein, { ...diagrammPunkte[2], anteil:null }]]
 ];
 for (const [name, ...params] of args) {
  const result = belegFunktion(name)(...params);
  assert.match(result, /Noch zu wenige Belegpreise für ein Diagramm \(2 von 3\)\./);
  assert.doesNotMatch(result, /<svg/);
 }
});

test('Diagramme haben die festen Farben in beiden Farbschemata und öffnen den Preis per Enter', () => {
 const palette = (bahn, bus, flug) => new RegExp(
  `--mode-bahn:\\s*${bahn};\\s*--mode-fernbus:\\s*${bus};\\s*--mode-flug:\\s*${flug};\\s*--mode-andere:\\s*var\\(--muted\\)`, 'g');
 assert.equal((html.match(palette('#1baf7a','#2a78d6','#eb6834')) ?? []).length, 1);
 assert.equal((html.match(palette('#199e70','#3987e5','#d95926')) ?? []).length, 2);
 assert.match(html, /tabindex="0" data-act="punktOeffnen"/);
 assert.match(html, /event\.key === "Enter"[\s\S]*?belegClick\(marke\)/);
 assert.match(html, /act === "punktOeffnen"[\s\S]*?go\("belege", punkt\.beleg\)/);
});

test('Modus- und Landfilter wählen dieselben Punkte für Diagramme und Datentabelle', () => {
 const filter = belegFunktion('belegChartFilter');
 const data = [...diagrammPunkte, { ...diagrammPunkte[0], id:'fr', land:'FR', mode:'pkw' }];
 assert.deepEqual(Array.from(filter(data, ['bahn'], 'DE'), p => p.id), ['p1','p2','p3','p4']);
 assert.deepEqual(Array.from(filter(data, ['andere'], ''), p => p.id), ['fr']);
 assert.deepEqual(Array.from(filter(data, [], ''), p => p.id), []);
});

test('KI-Übernahme gibt die Gesamtzahl der Reisenden an den Server weiter', () => {
 assert.match(html, /personenGesamt:\s*preis\.personen_gesamt/);
});

test('Ablage zeigt nur laufende Belege und solche mit Handlungsbedarf', () => {
 const offen = belegFunktion('belegOffen');
 for (const zustand of ['wartet', 'hochladen', 'dateipruefung', 'lesen', 'ungelesen', 'fehler', 'pruefen']) assert.equal(offen(zustand), true, zustand);
 for (const zustand of ['erledigt', 'verworfen']) assert.equal(offen(zustand), false, zustand);
});

test('Belegsuche liefert jeden Belegpreis als Zeile und findet über Schule, Ziel, Reiseweg und Bezeichnung', () => {
 const suche = belegFunktion('belegSuche');
 const schools = [{ id:'s1', name:'Deutsche Schule', place:'Dunakeszi', country:'HU' }, { id:'s2', name:'Deutsche Schule', place:'Stara Zagora', country:'BG' }];
 const events = [{ id:'e1', name:'SB 03-2027', place:'Lübeck' }];
 const belege = [
  { id:'b1', bezeichnung:'Abrechnung März', eingang:'2026-11-01T10:00:00Z', zustand:'erledigt', anmerkung:'' },
  { id:'b2', bezeichnung:'Ticket Sofia', eingang:'2026-11-03T10:00:00Z', zustand:'pruefen', anmerkung:'Rückfrage offen' },
  { id:'b3', bezeichnung:'Scan ohne Preise', eingang:'2026-11-02T10:00:00Z', zustand:'ungelesen', anmerkung:'' }
 ];
 const preise = [
  { id:'p1', beleg:'b1', school:'s1', event:'e1', ziel:null, dir:'hin', mode:'bahn', von:'Budapest', nach:'Lübeck', route:'Bahn über Wien', reisedatum:'2026-03-02', tarif:'' , notiz:'' },
  { id:'p2', beleg:'b1', school:'s1', event:'e1', ziel:null, dir:'rueck', mode:'bahn', von:'Lübeck', nach:'Budapest', route:'', reisedatum:'2026-03-08', tarif:'', notiz:'' },
  { id:'p3', beleg:'b2', school:'s2', event:null, ziel:{ name:'Weimar' }, dir:'hin', mode:'flug', von:'Sofia', nach:'Berlin', route:'Flug Sofia – Berlin', reisedatum:'2025-09-01', tarif:'', notiz:'' }
 ];
 const alle = suche(belege, preise, schools, events);
 assert.deepEqual(Array.from(alle, r => [r.beleg.id, r.preis?.id ?? null]), [['b2', 'p3'], ['b3', null], ['b1', 'p1'], ['b1', 'p2']]);
 assert.equal(alle[0].schule, 'Deutsche Schule – Stara Zagora (BG)');
 assert.equal(alle[0].ziel, 'Weimar');
 assert.equal(alle[2].ziel, 'Lübeck');
 const ids = (optionen) => Array.from(suche(belege, preise, schools, events, optionen), r => r.preis?.id ?? r.beleg.id);
 assert.deepEqual(ids({ text:'dunakeszi' }), ['p1', 'p2']);
 assert.deepEqual(ids({ text:'LÜBECK wien' }), ['p1']);
 assert.deepEqual(ids({ text:'flug' }), ['p3']);
 assert.deepEqual(ids({ text:'scan' }), ['b3']);
 assert.deepEqual(ids({ text:'rückfrage' }), ['p3']);
 assert.deepEqual(ids({ text:'gibt es nicht' }), []);
 assert.deepEqual(ids({ zustand:'erledigt' }), ['p1', 'p2']);
 assert.deepEqual(ids({ zustand:'pruefen', text:'bahn' }), []);
});

test('Ablage, Belegsuche und Analyse sind getrennte Bereiche mit eigener Adresse', () => {
 for (const ziel of ['ablage', 'belege', 'analyse']) assert.match(html, new RegExp(`<a class="railbtn" href="#/${ziel}" data-go="${ziel}"`), ziel);
 const bereich = belegFunktion('belegBereich');
 assert.deepEqual(['eingang', 'suche', 'auswertung'].map(bereich), ['ablage', 'belege', 'analyse']);
 assert.ok(!html.includes('data-act="belegTab"'), 'keine Reiter mehr');
 assert.ok(!html.includes('data-act="belegFilter"'), 'Ablage ohne Filterknöpfe');
 assert.match(html, /data-beleg-suche/);
 const tabelle = belegFunktion('belegSuchTabelle');
 const out = tabelle([{ beleg:{ id:'b1', bezeichnung:'<b>Bogen</b>', zustand:'erledigt' }, preis:null, schule:'', ziel:'' }]);
 assert.match(out, /&lt;b&gt;Bogen/);
 assert.match(out, /data-act="belegOeffnen" data-id="b1"/);
 assert.match(tabelle([]), /Keine Belege/);
});

test('chartPrognose zeigt je Projektwoche einen Balken gegen die Budgetobergrenze', () => {
 const chart = belegFunktion('chartPrognose');
 const wochen = [
  { event:{ id:'a', name:'SB 03 <Lübeck>' }, prognose:900, budget:1000, anteil:0.9 },
  { event:{ id:'b', name:'SB 05' }, prognose:2400, budget:1200, anteil:2 },
  { event:{ id:'c', name:'SB 09' }, prognose:null, budget:null, anteil:null }
 ];
 const svg = chart(wochen);
 assert.equal((svg.match(/class="chart-balken"/g) ?? []).length, 2);
 assert.match(svg, /role="img"/);
 assert.match(svg, /data-budgetgrenze="100"/);
 assert.match(svg, /SB 03 &lt;Lübeck&gt;/);
 assert.match(svg, /2\.400 € von 1\.200 € · 200 %/);
 assert.match(chart([wochen[2]]), /Noch keine Prognose/);
});

test('verlaufPerioden fasst Programmjahre mit gleichen Pauschalen zusammen', () => {
 const stufe = (green, nonGreen) => [{ vonKm:500, bisKm:1999, green, nonGreen }];
 const verlauf = [...[2021, 2022].map(jahr => ({ jahr, stufen:stufe(320, 275) })), ...[2024, 2025].map(jahr => ({ jahr, stufen:stufe(417, 309) }))];
 const perioden = JSON.parse(JSON.stringify(belegFunktion('verlaufPerioden')(verlauf)));
 assert.deepEqual(perioden.map(p => [p.von, p.bis, p.stufen[0].green]), [[2021, 2022, 320], [2024, 2025, 417]]);
});

test('chartVerlauf zeichnet Green und Non-Green eines Bandes über die Programmjahre', () => {
 const chart = belegFunktion('chartVerlauf');
 const jahr = (jahr, kurzGreen, green, nonGreen) => ({ jahr, stufen:[
  { vonKm:10, bisKm:99, green:kurzGreen, nonGreen:23 }, { vonKm:500, bisKm:1999, green, nonGreen }] });
 const verlauf = [jahr(2022, null, 320, 275), jahr(2023, null, 320, 275), jahr(2024, 56, 417, 309), jahr(2025, 56, 417, 309)];
 const svg = chart(verlauf, 500);
 assert.match(svg, /role="img"/);
 assert.equal((svg.match(/class="chart-treppe"/g) ?? []).length, 2);
 assert.match(svg, /data-budget="nonGreen"/);
 for (const j of [2022, 2023, 2024, 2025]) assert.ok(svg.includes(`>${j}<`), String(j));
 for (const betrag of ['320 €', '275 €', '417 €', '309 €']) assert.ok(svg.includes(betrag), betrag);
 assert.equal((svg.match(/data-reihe="green"/g) ?? []).length, 4);
 assert.equal((chart(verlauf, 10).match(/data-reihe="green"/g) ?? []).length, 2);
 assert.match(html, /run\("analysis"/);
 for (const marke of ['data-analyse-jahr', 'data-analyse-band']) assert.ok(html.includes(marke), marke);
});

test('Nutzung eines Werkzeugs: Abrufe gegen das Limit, sonst der Grund, warum es nicht läuft', () => {
 const toolNutzung = vm.runInNewContext(`(() => { ${rein?.[1] ?? ''}; return toolNutzung; })()`);
 const tool = (over = {}) => ({ module: true, enabled: true, off: null, blockedAt: null, pausedUntil: null,
   key: { required: false, set: false }, limit: { perDay: null, usedToday: 0, perMonth: null, usedMonth: 0, minIntervalMs: 0 }, ...over });
 const limit = (over) => ({ perDay: null, usedToday: 0, perMonth: null, usedMonth: 0, minIntervalMs: 0, ...over });
 const both = t => { const n = toolNutzung(t); return [n.text, n.warn]; };
 assert.deepEqual(both(tool({ limit: limit({ perDay: 700, usedToday: 100 }) })), ['100 von 700 Abrufen heute', '']);
 assert.deepEqual(both(tool({ limit: limit({ perDay: 1, usedToday: 1 }) })), ['1 von 1 Abruf heute', '']);
 assert.deepEqual(both(tool({ limit: limit({ perMonth: 240, usedMonth: 12 }) })), ['12 von 240 Abrufen im Monat', '']);
 assert.deepEqual(both(tool({ limit: limit({ perDay: 2000, usedToday: 1500, perMonth: 240 }) })), ['1.500 von 2.000 Abrufen heute', '']);
 assert.deepEqual(both(tool()), ['ohne Limit', '']);
 assert.deepEqual(both(tool({ module: false })), ['noch kein Modul', '']);
 assert.deepEqual(both(tool({ key: { required: true, set: false }, off: 'Duffel: Schlüssel fehlt.' })), ['ohne Limit', 'Schlüssel fehlt']);
 assert.deepEqual(both(tool({ blockedAt: '2026-11-28T10:00:00Z', off: 'hat blockiert' })), ['ohne Limit', 'gesperrt']);
 assert.deepEqual(both(tool({ pausedUntil: '2026-11-28T10:00:00Z', off: 'bittet um Pause' })), ['ohne Limit', 'pausiert']);
 assert.deepEqual(both(tool({ off: 'Transitous: Tageslimit erreicht.' })), ['ohne Limit', 'Transitous: Tageslimit erreicht.']);
 // Ausgeschaltet zeigt der Schalter; dafür braucht es keinen zweiten Hinweis.
 assert.deepEqual(both(tool({ enabled: false, off: 'Transitous ist ausgeschaltet (Arbeitsbereich).' })), ['ohne Limit', '']);
});

test('Werkzeugansicht: Schalter statt Zustand, Details zum Aufklappen, Schlüssel nur als Eingabe', () => {
 const start = html.indexOf('function viewQuellen');
 const view = html.slice(start, html.indexOf('\nfunction ', start + 10));
 assert.ok(view.includes('<th>Nutzung</th>'));
 assert.doesNotMatch(view, /<th>Zustand<\/th>|Protokoll der Werkzeugabfragen/);
 assert.match(html, /role="switch" aria-checked=/);
 assert.match(html, /data-act="toolMore"[^>]*aria-expanded=/);
 for (const act of ['toolKeySave', 'toolKeyDelete']) assert.ok(html.includes(`data-act="${act}"`), act);
 assert.ok(html.includes('run("set_provider_key"'));
 assert.match(html, /<input type="password"[^>]*autocomplete="off"[^>]*data-tool-key=/);
 // Der Schlüssel wird nie in den Zustand der Oberfläche gelegt und nie vorbelegt.
 assert.doesNotMatch(html, /ui\.[a-zA-Z]*[kK]ey[a-zA-Z]* *= *[^=]*\.value/);
 assert.doesNotMatch(html, /data-tool-key="[^"]*"[^>]*value=/);
 assert.match(html, /rel="noopener noreferrer"[^>]*>Schlüssel holen/);
});

test('Schlüssellink erscheint nur für gültige HTTPS-Adressen', () => {
 const helper = html.slice(html.indexOf('const esc ='), html.indexOf('let toastTimer'));
 const source = html.slice(html.indexOf('function toolKey('), html.indexOf('function toolMore('));
 const render = vm.runInNewContext(`${helper}
${source}
toolKey`, { isOwner:() => false, URL });
 const details = url => render({ key:{ required:true, url } });
 assert.match(details('https://example.org/key?a=1&b=2'), /href="https:\/\/example\.org\/key\?a=1&amp;b=2"/);
 for (const url of ['javascript:alert(1)', 'http://example.org/key', '//example.org/key', 'https://', null]) {
  assert.doesNotMatch(details(url), /<a\b/);
 }
});

test('Das Werkzeugprotokoll steht in der rechten Leiste und rollt in sich', () => {
 const start = html.indexOf('function sideQuellen');
 assert.ok(start > 0);
 const side = html.slice(start, html.indexOf('\nfunction ', start + 10));
 assert.ok(side.includes('Protokoll'));
 assert.match(html, /if \(ui\.view === "quellen"\) return sideQuellen\(\)/);
 assert.match(html, /\.side-log-list\s*\{[^}]*overflow-y\s*:\s*auto/);
});

test('Die Schulansicht zeigt Strecke und Fahrzeit auf der Straße mit Quelle und Stand', () => {
 const start = html.indexOf('function schoolOverview');
 const view = html.slice(start, html.indexOf('\nfunction ', start + 10));
 assert.match(view, /g\.road/);
 assert.match(view, /Quelle: \$\{esc\(r\.source\)\} · Stand \$\{esc\(stamp\(r\.at\)\)\}/);
});

test('Korrekturzeile formatiert leere Werte, deutsche Zahlen und Feldwerte', () => {
 const zeile = belegFunktion('korrekturZeile');
 assert.equal(zeile({ vorher:null, nachher:1234.56 }), 'leer → 1.234,56');
 assert.equal(zeile({ vorher:{ ort:'<Lodz>', land:'PL' }, nachher:null }), 'ort: <Lodz>, land: PL → leer');
 assert.equal(zeile({ vorher:true, nachher:false }), 'ja → nein');
});

test('Leere Preisfelder überschreiben beim Speichern keine gerade ergänzte Zuordnung', () => {
 const start = html.indexOf('function korrekturPreisDaten(');
 const source = html.slice(start, html.indexOf('\nasync function ', start));
 let vorher = { school:null, event:null, ziel:null };
 const daten = vm.runInNewContext(`(() => { ${rein[1]} ${source}; return korrekturPreisDaten; })()`, {
  belegFormValues:() => ({}), ev:() => undefined, fareById:() => vorher
 });
 const card = { dataset:{ id:'bp-1', beleg:'b-1' } };
 const ergaenzt = daten(card).fare;
 assert.equal(ergaenzt.school, undefined);
 assert.equal(ergaenzt.event, undefined);
 assert.equal(ergaenzt.ziel, undefined);
 vorher = { school:'sc-1', event:'ev-1', ziel:{ name:'Ziel' } };
 const geleert = daten(card).fare;
 assert.equal(geleert.school, null);
 assert.equal(geleert.event, null);
 assert.equal(geleert.ziel, null);
});

test('Werkzeugdetails zeigen Bedingungen nur mit Hinweistext und maskieren ihn', () => {
 const source = html.slice(html.indexOf('function toolMore('), html.indexOf('function toolRow('));
 const esc = text => String(text).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
 const render = vm.runInNewContext(`${source}; toolMore`, { esc, toolKey:() => '' });
 assert.match(render({ usageNote:'Nur <persönlich>' }), /<dt>Bedingungen<\/dt><dd>Nur &lt;persönlich&gt;<\/dd>/);
 assert.doesNotMatch(render({ usageNote:null }), /Bedingungen/);
});
