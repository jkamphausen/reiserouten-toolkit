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
