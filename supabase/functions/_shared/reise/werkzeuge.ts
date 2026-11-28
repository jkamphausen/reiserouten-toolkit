/**
 * Die Arbeitsschritte des Toolkits. Oberfläche und MCP-Server rufen genau diese Liste auf
 * (über die Edge Function `reise`); es gibt keinen zweiten Weg zu den Daten.
 *
 * Keine KI: Auswahl, Sortierung, Schätzung und Texte folgen den Regeln in config/*.json.
 */
import { bestPrice, Fail, validate, type AnyDoc, type Env, type Event, type Group, type Kind, type Leg, type Option, type Price, type School, type Station } from './modell.ts';
import {
	bookingLinks, geocode, isRailStop, MODULE, providerInfo, Q, runId, runTool, startRun, statusSnapshot,
	type Abschluss, type Eingabe, type Ergebnis, type Itinerary, type Lauf
} from './quellen.ts';
import {
	addDays, airport, airportsNear, budget, comparisonDate, dayNote, DIRS, EINST, ERASMUS, flightMinutes, flightRestriction, hash, haversine,
	isDate, isTime, localDay, MODES, REGELN, slug, travelDates, violations, zonedToUtc, type Airport, type Dir, type Mode, type Pos
} from './rechnen.ts';
import { fromBase64, parseCsv, readImport, readXlsx, SPALTEN, toBase64, writeXlsx } from './tabelle.ts';
import { compare, exportTable, fmtDate, MODE_NAME, proposal } from './vergleich.ts';

import type { TarifPreis } from './tarif.ts';

type P = Record<string, unknown>;
type Role = 'viewer' | 'editor' | 'owner';

// ---------- Eingaben ----------
const S = (v: unknown, name: string, max = 200): string => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Fail(`${name} fehlt oder ist ungültig.`); return v.trim(); };
const N = (v: unknown, name: string, lo: number, hi: number): number => { if (typeof v !== 'number' || !isFinite(v) || v < lo || v > hi) throw new Fail(`${name} muss eine Zahl zwischen ${lo} und ${hi} sein.`); return v; };
const oneOf = <T extends string>(v: unknown, name: string, list: readonly T[]): T => { if (!list.includes(v as T)) throw new Fail(`${name} muss eines von ${list.join(', ')} sein.`); return v as T; };

// ---------- Daten eines Auftrags ----------
async function open(env: Env) {
	const cache = new Map<Kind, Map<string, AnyDoc>>();
	/** gespeicherter Stand je Objekt, um unveränderte Objekte nicht neu zu schreiben */
	const saved = new Map<string, string>();
	const all = async <T extends AnyDoc>(kind: Kind): Promise<T[]> => {
		if (!cache.has(kind)) {
			const list = await env.store.list<T>(kind);
			cache.set(kind, new Map(list.map((d) => [d.id, d])));
			for (const d of list) saved.set(`${kind}:${d.id}`, JSON.stringify(d));
		}
		return [...cache.get(kind)!.values()] as T[];
	};
	const get = async <T extends AnyDoc>(kind: Kind, id: unknown, name: string): Promise<T> => {
		const d = (await all<T>(kind)).find((x) => x.id === id);
		if (!d) throw new Fail(`${name} „${String(id).slice(0, 80)}“ gibt es nicht.`, 404);
		return d;
	};
	/** einzige Stelle, an der gespeichert wird: erst prüfen, dann schreiben */
	const save = async (kind: Kind, doc: AnyDoc) => {
		const why = validate(kind, doc);
		if (why) throw new Fail(`${kind}: ${why}`);
		await all(kind);
		const json = JSON.stringify(doc);
		if (saved.get(`${kind}:${doc.id}`) === json) return;
		await env.store.put(kind, doc);
		saved.set(`${kind}:${doc.id}`, json);
		cache.get(kind)!.set(doc.id, doc);
	};
	const drop = async (kind: Kind, id: string) => { await all(kind); if (cache.get(kind)!.delete(id)) { saved.delete(`${kind}:${id}`); await env.store.remove(kind, id); } };
	return { all, get, save, drop };
}
type Db = Awaited<ReturnType<typeof open>>;
const today = (env: Env) => env.now().toISOString().slice(0, 10);
const DIR_NAME: Record<Dir, string> = { hin: 'hin', rueck: 'rück' };
function positiveId(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
	const n = N(value, field, min, max);
	if (!Number.isSafeInteger(n)) throw new Fail(`${field} muss ganzzahlig sein.`);
	return n;
}
const persons = (g: Group) => g.students + g.adults;

// ---------- Budget (F2–F5) ----------
const BUDGET_LOOKUP_MS = 30_000;
async function budgetFor(db: Db, env: Env, g: Group, lookupUntil?: number, lauf?: Lauf): Promise<{ group: string; ok: boolean; message: string }> {
	const s = await db.get<School>('school', g.school, 'Schule'), e = await db.get<Event>('event', g.event, 'Projektwoche');
	if (s.lat == null || s.lon == null) {
		if (lookupUntil !== undefined && env.now().getTime() >= lookupUntil) {
			return { group: g.id, ok: false, message: `${s.name}: Ort noch nicht zugeordnet – bitte „Budget berechnen“ erneut ausführen.` };
		}
		const place = await autoPlace(db, env, s, lookupUntil, lauf && { ...lauf, event: e.id, group: g.id });
		if (!place.ok) return { group: g.id, ...place };
	}
	const b = budget(haversine({ lat: s.lat!, lon: s.lon! }, e), persons(g), e.programYear, env.now().toISOString());
	// gleiche Werte → alter Stand bleibt (Wiederholbarkeit)
	if (g.budget && JSON.stringify({ ...g.budget, at: '' }) === JSON.stringify({ ...b, at: '' })) b.at = g.budget.at;
	g.budget = b;
	await db.save('group', g);
	return { group: g.id, ok: true, message: `${s.name}: ${b.km.toLocaleString('de-DE')} km, ${b.green.toLocaleString('de-DE')} € Green Travel / ${b.nonGreen.toLocaleString('de-DE')} € Non-Green Travel${b.warning ? '. ' + b.warning : ''}` };
}

// ---------- Ortssuche: Vorschläge für Koordinaten, Bahnhöfe und Flughäfen ----------
const nearby = (pos: Pos) => airportsNear(pos, EINST.flug_umkreis_km, EINST.flug_kandidaten);
const airportCodes = (pos: Pos) => nearby(pos).map((a) => a.iata);
const flightAirports = (pos: Pos, saved: string[]) => saved.length
	? [...new Set(saved)].map(airport).filter((a): a is Airport => a !== null && haversine(pos, a) <= EINST.flug_umkreis_km)
	: nearby(pos);

async function lookup(env: Env, text: string, country: string, sch: School | null, until?: number, lauf?: Lauf) {
	const remaining = () => until === undefined ? Infinity : Math.max(0, until - env.now().getTime());
	// Das Zeitfenster gilt auch nach der Wartezeit für das Abfragelimit.
	const sourceEnv: Env = until === undefined ? env : {
		...env,
		sleep: (ms) => env.sleep(Math.min(ms, remaining())),
		fetch: (url, init) => {
			const ms = remaining();
			if (!ms) throw new DOMException('Zeitfenster für Ortssuche abgelaufen', 'TimeoutError');
			const timeout = AbortSignal.timeout(ms);
			return env.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout });
		}
	};
	const notes: string[] = [];
	let state: Abschluss = 'leer';
	const q = async (type: 'STOP' | 'PLACE,ADDRESS') => {
		if (!remaining()) return [];
		const r = await geocode(sourceEnv, text, type, lauf);
		if (r.grund && !notes.includes(r.grund)) notes.push(r.grund);
		if (r.status !== 'leer') state = r.status;
		const data = r.daten ?? [];
		const inCountry = data.filter((x) => !country || x.country === country);
		return inCountry.length ? inCountry : data;
	};
	const stops = await q('STOP'), places = await q('PLACE,ADDRESS');
	const rail = stops.filter(isRailStop), stations = (rail.length ? rail : stops).slice(0, 6).map((x) => ({ name: x.name, id: x.id, lat: x.lat, lon: x.lon, area: x.area, country: x.country }));
	const coordinates = [
		...(sch?.lat != null ? [{ name: `${sch.place} (bisher gespeichert)`, lat: sch.lat, lon: sch.lon!, area: '', country: sch.country }] : []),
		...places.slice(0, 4).map((x) => ({ name: x.name, lat: x.lat, lon: x.lon, area: x.area, country: x.country })),
		...stations.slice(0, 1).map((x) => ({ name: `${x.name} (Bahnhof als Ortsmitte)`, lat: x.lat, lon: x.lon, area: x.area, country: x.country }))
	];
	const at = coordinates[0];
	return {
		query: { text, country }, coordinates, stations, airports: at ? nearby(at).map((a) => ({ iata: a.iata, name: a.name, km: a.km })) : [],
		notes, state: state as Abschluss, source: Q.transitous.nachweis, at: env.now().toISOString(), confirmed: sch?.confirmed ?? null
	};
}
/** Erster Treffer im angegebenen Land. Die Schule bleibt unbestätigt, damit die Oberfläche „Ort bestätigen“ zeigt. */
async function autoPlace(db: Db, env: Env, s: School, until?: number, lauf?: Lauf): Promise<{ ok: boolean; message: string; state: Abschluss }> {
	const r = await lookup(env, s.place, s.country, null, until, lauf), c = r.coordinates.find((x) => x.country === s.country);
	if (!c) return { ok: false, state: r.state === 'ok' ? 'leer' : r.state, message: `${s.name}: „${s.place}“ (${s.country}) nicht gefunden${r.notes.length ? ' – ' + r.notes[0] : ''}. Bitte den Ort von Hand zuordnen.` };
	const st = r.stations.find((x) => x.country === s.country && haversine(x, c) < 30);
	s.lat = c.lat; s.lon = c.lon; s.station = st ? { name: st.name, id: st.id, lat: st.lat, lon: st.lon } : null;
	s.airports = airportCodes(c);
	await db.save('school', s);
	return { ok: true, state: 'ok', message: `${s.name}: automatisch zugeordnet – ${c.name}${st ? ', ' + st.name : ''}. Bitte prüfen.` };
}

function toolInput(s: School, e: Event, g: Group, dir: Dir, mode: Mode, date: string, stations = false): Eingabe {
	const school = stations && s.station ? s.station : { lat: s.lat!, lon: s.lon! };
	const target = stations && e.station ? e.station : e;
	return {
		von: dir === 'hin' ? { lat: school.lat, lon: school.lon, land: s.country } : { lat: target.lat, lon: target.lon },
		nach: dir === 'hin' ? { lat: target.lat, lon: target.lon } : { lat: school.lat, lon: school.lon, land: s.country },
		datum: date, zeit: dir === 'hin' ? e.latestArrival : e.earliestDeparture, zeitzone: e.tz, richtung: dir,
		verkehrsmittel: mode, personen: { jugendliche: g.students, erwachsene: g.adults }
	};
}

function formulaPrice(result: Ergebnis, link?: string): Price | null {
	if (result.status !== 'ok' || !result.daten) return null;
	const data = result.daten as { gesamt: number; proPerson: number };
	return { total: data.gesamt, perPerson: data.proPerson, currency: 'EUR', source: REGELN.quelle, at: result.stand,
		status: 'schaetzung', tool: 'formel', ...(link ? { link } : {}) };
}

function saveEstimate(o: Option, price: Price, keepTime: boolean) {
	const prev = o.prices.find((p) => p.status === 'schaetzung');
	if (keepTime && prev?.total === price.total) price.at = prev.at;
	o.prices = [price, ...o.prices.filter((p) => p.status !== 'schaetzung')];
}

async function retireOptions(db: Db, old: Option[], fresh: Option[] = []) {
	for (const o of old) {
		if (fresh.some((item) => item.id === o.id)) continue;
		// Gewähltes und von Hand Bepreistes verschwindet nicht still.
		if (o.selected || o.prices.some((price) => price.status === 'manuell')) {
			await db.save('option', { ...o, stale: true, rank: 99 });
		} else await db.drop('option', o.id);
	}
}

// ---------- Verbindungen (F6–F8), Flug-Abschätzung, Schätzpreis (F12), Links, Gruppenhinweis (F15) ----------
async function search(db: Db, env: Env, g: Group, dir: Dir, mode: Mode, lauf: Lauf) {
	const s = await db.get<School>('school', g.school, 'Schule'), e = await db.get<Event>('event', g.event, 'Projektwoche');
	const noteKey = `${dir}.${mode}`, n = persons(g), now = env.now().toISOString();
	const provider = mode === 'flug' ? 'formel' : 'transitous';
	const done = async (state: Abschluss, options: number, message: string, note: string | null) => {
		if (note) g.notes[noteKey] = note; else delete g.notes[noteKey];
		await db.save('group', g);
		return { dir, mode, ok: state === 'ok' || state === 'leer', state, provider, options, message };
	};
	const transitOff = mode !== 'flug' && (s.lat == null || s.lon == null)
		? (await providerInfo(env, 'transitous', e.id)).off : null;
	if (transitOff) {
		const count = (await db.all<Option>('option')).filter((o) => o.group === g.id && o.dir === dir && o.mode === mode).length;
		return { dir, mode, ok: false, state: 'uebersprungen' as const, provider: 'transitous', options: count, message: transitOff };
	}
	if (s.lat == null || s.lon == null) return done('uebersprungen', 0, `${s.name}: Der Ort ist noch nicht zugeordnet.`, 'Ort nicht zugeordnet');
	const requested = dir === 'hin' ? e.arrivalDate : e.departureDate;
	const old = (await db.all<Option>('option')).filter((o) => o.group === g.id && o.dir === dir && o.mode === mode);
	const fresh: Option[] = [];
	const base = { group: g.id, event: e.id, school: s.id, dir, mode, requestedDate: requested, selected: false, hints: [] as Option['hints'] };
	let note: string | null = null, message: string;

	const restricted = mode === 'flug' ? flightRestriction(e.programYear, s, e) : null;
	if (restricted) {
		await retireOptions(db, (await db.all<Option>('option')).filter((o) => o.group === g.id && o.mode === 'flug'));
		for (const direction of DIRS) g.notes[`${direction}.flug`] = restricted;
		return done('leer', 0, restricted, restricted);
	}

	if (mode === 'flug') {
		const rail = (await db.all<Option>('option'))
			.filter((o) => o.group === g.id && o.dir === dir && o.mode === 'bahn' && !o.stale && !o.violations?.length)
			.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))[0];
		const railNote = g.notes[`${dir}.bahn`];
		const railSearched = rail || ['keine Fahrplandaten', 'keine machbare Verbindung gefunden', 'keine Verbindung gefunden']
			.some((text) => railNote?.startsWith(text));
		const schoolPos = { lat: s.lat, lon: s.lon };
		const [start, goal] = dir === 'hin' ? [schoolPos, e] : [e, schoolPos];
		const [starts, goals] = dir === 'hin' ? [flightAirports(start, s.airports), flightAirports(goal, e.airports)]
			: [flightAirports(start, e.airports), flightAirports(goal, s.airports)];
		if (!railSearched) note = 'erst nach einer gelungenen Bahnsuche geprüft';
		else if (rail && rail.minutes < e.flightFromHours * 60) note = `nicht geprüft: Bahn braucht ${Math.floor(rail.minutes / 60)} h, Flüge erst ab ${e.flightFromHours} h`;
		else if (!starts.length || !goals.length) note = `kein Flughafen im Umkreis von ${EINST.flug_umkreis_km} km`;
		else {
			const pairs = starts.flatMap((from) => goals.filter((to) => from.iata !== to.iata).map((to) => ({
				from, to, largeCount: Number(from.large) + Number(to.large),
				duration: flightMinutes(haversine(start, from), haversine(from, to), haversine(to, goal))
			}))).sort((a, b) => b.largeCount - a.largeCount || a.duration.total - b.duration.total
				|| a.from.iata.localeCompare(b.from.iata) || a.to.iata.localeCompare(b.to.iata));
			for (const { from, to, duration } of pairs.slice(0, EINST.optionen_je_richtung)) {
				const legs: Leg[] = [
					{ kind: 'zubringer', line: 'Weg zum Flughafen und Vorlauf', agency: '', from: dir === 'hin' ? s.place : e.place, to: from.name, dep: null, arr: null, minutes: duration.before },
					{ kind: 'flug', line: `${from.iata} → ${to.iata}`, agency: '', from: from.name, to: to.name, dep: null, arr: null, minutes: duration.air },
					{ kind: 'zubringer', line: 'Weg vom Flughafen', agency: '', from: to.name, to: dir === 'hin' ? e.place : s.place, dep: null, arr: null, minutes: duration.after }
				];
				const id = `op-${hash([g.id, dir, mode, from.iata, to.iata].join('|'))}`;
				fresh.push({
					...base, id, dep: null, arr: null, minutes: duration.total, transfers: 0, legs, agencies: [],
					rank: fresh.length + 1, date: requested, substitute: false, needsExtraDay: false, estimated: true, violations: [], dayNote: null,
					source: {
						name: 'Eigene Berechnung (Abschätzung ohne Flugplandaten; ob die Strecke geflogen wird, ist nicht geprüft)', at: now
					},
					prices: [],
					links: bookingLinks({ mode, dir, legs, dep: null, requestedDate: requested, date: requested }, g, null, { from: from.iata, to: to.iata })
				});
			}
			if (!fresh.length) note = 'Start- und Zielflughafen sind gleich';
		}
		message = fresh.length ? `Flug: ${fresh.length} Verbindung(en) von Tür zu Tür abgeschätzt` : `Flug: ${note}`;
	} else {
		const tries = travelDates(requested, today(env), g.substitute[dir]);
		// Gesucht wird von Bahnhof zu Bahnhof, wo einer zugeordnet ist – sonst hängt die Quelle Stadtverkehr bis zur Ortsmitte an.
		const sp = s.station ?? { lat: s.lat, lon: s.lon }, ep = e.station ?? e;
		const extraOk = g.extraDay > 0;
		let t = tries[0], deadline = new Date(0), at = now, stale: string | null = null, onDay: Itinerary[] = [];
		for (t of tries) {
			deadline = zonedToUtc(t.date, dir === 'hin' ? e.latestArrival : e.earliestDeparture, e.tz);
			const r = await runTool(env, 'transitous', toolInput(s, e, g, dir, mode, t.date, true), {
				...lauf, job: `${MODE_NAME[mode]} ${DIR_NAME[dir]}, ${fmtDate(t.date)}`
			}) as Ergebnis<{ verbindungen: Itinerary[] }>;
			if (r.status === 'fehler' || r.status === 'uebersprungen') {
				return { dir, mode, ok: false, state: r.status, provider, options: old.length, message: r.grund ?? r.kurz };
			}
			const its = r.daten?.verbindungen ?? [];
			at = r.stand;
			stale = r.grund ?? null;
			onDay = its.filter((it) => {
				if (!it.legs.length || (mode === 'fernbus' && !it.legs.some((l) => l.kind === 'fernbus'))) return false;
				if (!Number.isFinite(Date.parse(it.dep)) || !Number.isFinite(Date.parse(it.arr))) return false;
				const arrivalOrDeparture = dir === 'hin' ? it.arr : it.dep;
				const day = localDay(arrivalOrDeparture, e.tz);
				return day === t.date || (extraOk && day === addDays(t.date, dir === 'hin' ? -1 : 1));
			});
			if (onDay.length) break;
		}
		if (onDay.length) {
			if (t.substitute) g.substitute[dir] = t.date; else delete g.substitute[dir];
		}
		const ranked = onDay.map((it) => {
			const needsExtraDay = dir === 'hin'
				? localDay(it.dep, it.legs[0].fromTz) < localDay(it.arr, e.tz)
				: localDay(it.arr, it.legs[it.legs.length - 1].toTz) > localDay(it.dep, e.tz);
			const score = it.minutes + EINST.umstieg_malus_min * it.transfers + (needsExtraDay && !extraOk ? EINST.fehlender_zusatztag_malus_min : 0);
			return { it, needsExtraDay, score, violations: violations(it, { dir, deadline, tz: e.tz }).slice(0, 5).map((v) => v.slice(0, 200)) };
		}).sort((a, b) => a.score - b.score || a.it.dep.localeCompare(b.it.dep));
		const feasible = ranked.filter((r) => !r.violations.length).slice(0, EINST.optionen_je_richtung);
		const rejected = ranked.filter((r) => r.violations.length).slice(0, EINST.optionen_mit_verstoss_je_richtung);
		const saved = [...feasible.map((r, i) => ({ ...r, rank: i + 1 })), ...rejected.map((r, i) => ({ ...r, rank: i + 51 }))];
		for (const { it, needsExtraDay, rank, violations } of saved) {
			const id = `op-${hash([g.id, dir, mode, ...it.legs.map((l) => `${l.dep}${l.fromStop ?? l.from}${l.toStop ?? l.to}${l.line}`)].join('|'))}`;
			const o: Option = {
				...base, id, dep: it.dep, arr: it.arr, minutes: it.minutes, transfers: it.transfers, legs: it.legs, agencies: [...new Set(it.legs.map((l) => l.agency).filter(Boolean))],
				rank, date: t.date, substitute: t.substitute, needsExtraDay, estimated: false, violations,
				dayNote: dayNote(it, { dir, day: t.date, tz: e.tz }),
				source: { name: Q.transitous.name, at, ...(stale ? { note: stale } : {}) }, prices: [], links: []
			};
			const home = { name: s.station?.name || s.place, lat: sp.lat, lon: sp.lon }, venue = { name: e.station?.name || e.place, lat: ep.lat, lon: ep.lon };
			o.links = bookingLinks(o, g, dir === 'hin' ? { from: home, to: venue } : { from: venue, to: home }, null);
			if (mode === 'bahn' && n >= EINST.gruppentarif_ab_personen) o.hints = [{ text: `DB-Gruppentarif möglich (ab ${EINST.gruppentarif_ab_personen} Personen, kein Live-Preis)`, url: EINST.gruppentarif_link }];
			fresh.push(o);
		}
		if (!onDay.length) {
			const dates = tries.filter((attempt) => attempt.substitute).map((attempt) => fmtDate(attempt.date));
			note = `keine Fahrplandaten für den ${fmtDate(requested)}${dates.length ? ' und die Vergleichsdaten ' + dates.join(', ') : ''}`;
		} else if (!feasible.length) {
			note = `keine machbare Verbindung gefunden (${rejected.length} mit Verstoß)`;
		}
		const fallback = onDay.length && t.substitute ? `. ${comparisonDate(t.date, requested)}` : '';
		const withViolations = rejected.length ? `, ${rejected.length} weitere mit Verstoß` : '';
		message = `${MODE_NAME[mode]} ${DIR_NAME[dir]}: ${feasible.length} Verbindung(en)${withViolations}${fallback}${note ? '. ' + note : ''}${stale ? '. ' + stale : ''}`;
	}

	// Ohne Schätzung kann eine neue Option nicht gespeichert werden.
	const estimated = fresh.length ? await runTool(env, 'formel', {
		...toolInput(s, e, g, dir, mode, requested),
		von: { lat: s.lat, lon: s.lon, land: s.country }, nach: { lat: e.lat, lon: e.lon }
	}, { ...lauf, job: `Schätzung ${MODE_NAME[mode]} ${DIR_NAME[dir]}` }) : null;
	if (estimated && estimated.status !== 'ok') {
		return done(estimated.status, old.length, estimated.grund ?? estimated.kurz, null);
	}
	for (const o of fresh) {
		const prev = old.find((x) => x.id === o.id);
		o.prices = [...(prev?.prices ?? [])];
		saveEstimate(o, formulaPrice(estimated!, o.links[0]?.url)!, true);
		o.selected = prev?.selected ?? false;
		if (o.estimated && prev) o.source.at = prev.source.at;
		await db.save('option', o);
	}
	await retireOptions(db, old, fresh);
	return done(fresh.length ? 'ok' : 'leer', fresh.length, message, note);
}

// ---------- Werkzeuge ----------
export interface Tool { min: Role; writes: boolean; run: (env: Env, p: P) => Promise<unknown> }
const eventOf = (db: Db, p: P) => db.get<Event>('event', p.event, 'Projektwoche');
const groupsOf = async (db: Db, e: Event) => (await db.all<Group>('group')).filter((g) => g.event === e.id).sort((a, b) => a.id.localeCompare(b.id));

async function refreshTariff(db: Db, env: Env, o: Option, g: Group, school: School, event: Event, lauf: Lauf) {
	let result: Ergebnis;
	if (school.lat == null || school.lon == null) {
		result = { status: 'uebersprungen', daten: null, quelle: Q.tarifregel.name, stand: env.now().toISOString(),
			kosten: 0, kurz: 'Ort nicht zugeordnet', cache: false, veraltet: false };
	} else {
		const input = toolInput(school, event, g, o.dir, o.mode, o.requestedDate);
		const ab = Date.parse(o.dep ?? ''), an = Date.parse(o.arr ?? '');
		const stop = (value?: string) => typeof value === 'string' ? value.slice(0, 300) : undefined;
		if (o.mode === 'bahn' && !o.estimated && Number.isFinite(ab) && an >= ab && o.legs.length <= 40) {
			input.verbindung = {
				ab: new Date(ab).toISOString(), an: new Date(an).toISOString(),
				abschnitte: o.legs.map((leg) => ({
					produkt: leg.product, vonHalt: stop(leg.fromStop), nachHalt: stop(leg.toStop), zeitzone: stop(leg.fromTz)
				}))
			};
		}
		result = await runTool(env, 'tarifregel', input, { ...lauf, job: `Tarifregel ${DIR_NAME[o.dir]}, ${fmtDate(o.requestedDate)}` });
	}
	const data = result.daten as TarifPreis | null;
	const price: Price | null = result.status === 'ok' && data ? {
		status: 'tarif', tool: 'tarifregel', source: `Tarifregel: ${data.name}`, total: data.gesamt, perPerson: data.proPerson,
		at: result.stand, currency: 'EUR', link: data.quelle,
		note: `${data.tickets} Ticket(s) für ${persons(g)} Personen · ${data.hinweise.join(' · ')}`.slice(0, 500)
	} : null;
	o.prices = o.prices.filter((p) => p.status !== 'tarif');
	if (price) o.prices.push(price);
	await db.save('option', o);
	return { result, price, ticketName: data?.name };
}

async function tariffsForDirection(db: Db, env: Env, g: Group, school: School, event: Event, dir: Dir, lauf: Lauf) {
	const options = (await db.all<Option>('option')).filter((o) => o.group === g.id && o.dir === dir && o.mode === 'bahn' && !o.estimated)
		.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
	const names = new Set<string>();
	const reasons = new Set<string>();
	let priced = 0, skipped = 0, failed = false;
	for (const o of options) {
		const { result, price, ticketName } = await refreshTariff(db, env, o, g, school, event, lauf);
		if (price) {
			priced++;
			if (ticketName) names.add(ticketName);
		}
		else reasons.add(result.grund ?? result.kurz);
		if (result.status === 'fehler') failed = true;
		if (result.status === 'uebersprungen') skipped++;
	}
	const state: Abschluss = priced ? 'ok' : failed ? 'fehler' : options.length && skipped === options.length ? 'uebersprungen' : 'leer';
	const label = `Tarifregel ${DIR_NAME[dir]}:`;
	const message = priced ? `${label} ${priced} von ${options.length} Verbindungen (${[...names].join(', ')})`
		: `${label} nicht anwendbar (${[...reasons].join('; ') || 'keine Bahnverbindung'})`;
	return { step: `tarif.${dir}`, provider: 'tarifregel', state, ok: state !== 'fehler' && state !== 'uebersprungen', message };
}


export const TOOLS: Record<string, Tool> = {
	list_events: {
		min: 'viewer', writes: false,
		run: async (env) => {
			const db = await open(env), groups = await db.all<Group>('group');
			return (await db.all<Event>('event')).sort((a, b) => a.arrivalDate.localeCompare(b.arrivalDate)).map((e) => {
				const mine = groups.filter((g) => g.event === e.id);
				return { ...e, schools: mine.length, persons: mine.reduce((s, g) => s + persons(g), 0) };
			});
		}
	},

	upsert_event: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env);
			const id = p.id == null ? `ev-${slug(S(p.name, 'name', 120))}` : S(p.id, 'id', 120);
			const old = (await db.all<Event>('event')).find((e) => e.id === id);
			const v = <K extends keyof Event>(k: K, dflt?: Event[K]): Event[K] => (p[k] !== undefined ? (p[k] as Event[K]) : old ? old[k] : (dflt as Event[K]));
			let lat = v('lat'), lon = v('lon'), found: Station | null | undefined;
			// Ohne Koordinaten – oder wenn nur der Ort geändert wurde – sucht das Werkzeug den Ort selbst (erster Treffer).
			if (p.lat === undefined && (typeof lat !== 'number' || (old && p.place !== undefined && p.place !== old.place))) {
				const r = await lookup(env, S(v('place'), 'place', 120), '', null), c = r.coordinates[0];
				if (!c) throw new Fail(`Zielort „${v('place')}“ nicht gefunden${r.notes.length ? ' – ' + r.notes[0] : ''}. Anderen Namen versuchen oder lat/lon angeben.`);
				const st = r.stations.find((x) => haversine(x, c) < 30);
				lat = c.lat; lon = c.lon; found = st ? { name: st.name, id: st.id, lat: st.lat, lon: st.lon } : null;
			}
			if (typeof lat !== 'number' || typeof lon !== 'number') throw new Fail('Zielkoordinaten fehlen.');
			const arrivalDate = v('arrivalDate');
			const e: Event = {
				id, name: v('name'), place: v('place'), lat, lon,
				station: p.station == null && found !== undefined ? found : v('station', null),
				airports: p.airports !== undefined ? v('airports') : (found !== undefined || !old ? airportCodes({ lat, lon }) : old.airports),
				arrivalDate, departureDate: v('departureDate'), latestArrival: v('latestArrival', '18:00'), earliestDeparture: v('earliestDeparture', '09:00'),
				programYear: v('programYear', isDate(arrivalDate) ? +arrivalDate.slice(0, 4) : 0), flightFromHours: v('flightFromHours', EINST.flug_ab_bahn_stunden), tz: v('tz', EINST.zeitzone_ziel)
			};
			if (!ERASMUS[String(e.programYear)]) throw new Fail(`Für das Programmjahr ${e.programYear} gibt es keine Pauschalen-Datei (vorhanden: ${Object.keys(ERASMUS).join(', ')}).`);
			if (!isTime(e.latestArrival) || !isTime(e.earliestDeparture)) throw new Fail('Späteste Ankunft und früheste Abfahrt als HH:MM.');
			await db.save('event', e);
			if (old && (old.lat !== e.lat || old.lon !== e.lon || old.programYear !== e.programYear)) {
				for (const g of await groupsOf(db, e)) await budgetFor(db, env, g, 0);
			}
			return e;
		}
	},

	import_groups: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const lookupUntil = env.now().getTime() + BUDGET_LOOKUP_MS;
			const db = await open(env), e = await eventOf(db, p), run = await startRun(env, p.run);
			let table: string[][];
			if (typeof p.csv === 'string') table = parseCsv(p.csv);
			else if (typeof p.xlsx === 'string') { try { table = await readXlsx(fromBase64(p.xlsx)); } catch (err) { throw new Fail(`Excel-Datei nicht lesbar: ${(err as Error).message}`); } }
			else if (Array.isArray(p.rows)) table = [SPALTEN, ...p.rows.map((r) => SPALTEN.map((c) => String((r as P)?.[c] ?? '')))];
			else throw new Fail('Erwartet csv (Text), xlsx (Base64) oder rows (Liste).');
			if (table.length > 500) throw new Fail('Höchstens 500 Zeilen.');
			const { rows, errors } = readImport(table);
			const out: { line: number; school: string; group: string; created: boolean }[] = [];
			const budgets = { computed: 0, open: [] as { group: string; message: string }[] };
			for (const r of rows) {
				const sid = `sc-${slug(`${r.land}-${r.ort}-${r.schule}`, 60)}`, gid = `gr-${e.id.replace(/^ev-/, '')}-${sid.replace(/^sc-/, '')}`;
				const s0 = (await db.all<School>('school')).find((s) => s.id === sid), g0 = (await db.all<Group>('group')).find((g) => g.id === gid);
				const s: School = s0 ? { ...s0, name: r.schule } : { id: sid, name: r.schule, place: r.ort, country: r.land, lat: null, lon: null, station: null, airports: [], confirmed: false };
				// Koordinaten aus der Datei gelten als Vorschlag, bis die Zuordnung bestätigt ist
				if (r.lat != null && !s.confirmed) { s.lat = r.lat; s.lon = r.lon; }
				const g: Group = { ...(g0 ?? { id: gid, event: e.id, school: sid, budget: null, substitute: {}, notes: {} }), students: r.schueler, adults: r.begleitungen, ages: r.altersgruppen, extraDay: r.zusatztag };
				try {
					await db.save('school', s); await db.save('group', g);
					const { group, ok, message } = await budgetFor(db, env, g, lookupUntil, { run });
					if (ok) budgets.computed++; else budgets.open.push({ group, message });
					out.push({ line: r.line, school: sid, group: gid, created: !g0 });
				} catch (err) { if (!(err instanceof Fail)) throw err; errors.push({ line: r.line, message: err.message }); }
			}
			return { imported: out.length, created: out.filter((o) => o.created).length, updated: out.filter((o) => !o.created).length, groups: out, errors: errors.sort((a, b) => a.line - b.line), columns: SPALTEN, budgets, run };
		}
	},

	list_groups: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const db = await open(env), e = await eventOf(db, p), schools = await db.all<School>('school'), options = await db.all<Option>('option');
			return (await groupsOf(db, e)).map((g) => {
				const s = schools.find((x) => x.id === g.school)!, mine = options.filter((o) => o.group === g.id);
				const count = Object.fromEntries(DIRS.map((d) => [d, Object.fromEntries(MODES.map((m) => [m, mine.filter((o) => o.dir === d && o.mode === m).length]))]));
				const open_ = [!s.confirmed && 'Ort und Startbahnhof bestätigen', !g.budget && 'Budget berechnen', ...DIRS.filter((d) => !mine.some((o) => o.dir === d && o.mode === 'bahn')).map((d) => `Bahn ${DIR_NAME[d]} suchen`),
					...DIRS.filter((d) => !mine.some((o) => o.dir === d && o.selected)).map((d) => `Vorschlag ${DIR_NAME[d]} wählen`)].filter(Boolean);
				return { group: g.id, school: s, students: g.students, adults: g.adults, ages: g.ages, extraDay: g.extraDay, budget: g.budget, options: count, substitute: g.substitute, notes: g.notes, selected: mine.filter((o) => o.selected).map((o) => o.id), open: open_ };
			});
		}
	},

	resolve_place: {
		min: 'editor', writes: false, // schreibt nur Zwischenspeicher und Protokoll
		run: async (env, p) => {
			const db = await open(env);
			const sch = p.school == null ? null : await db.get<School>('school', p.school, 'Schule');
			const run = await startRun(env, p.run);
			const event = p.event === undefined ? undefined : (await eventOf(db, p)).id;
			const text = sch ? sch.place : S(p.text, 'text', 120);
			const country = sch ? sch.country : p.country == null ? '' : S(p.country, 'country', 2).toUpperCase();
			return { ...await lookup(env, text, country, sch, undefined, { run, event }), run };
		}
	},

	confirm_place: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), s = await db.get<School>('school', p.school, 'Schule');
			const run = await startRun(env, p.run);
			s.lat = N(p.lat, 'lat', -90, 90); s.lon = N(p.lon, 'lon', -180, 180);
			const st = p.station as P | null | undefined;
			s.station = st ? { name: S(st.name, 'station.name'), id: typeof st.id === 'string' ? st.id.slice(0, 300) : '', lat: N(st.lat, 'station.lat', -90, 90), lon: N(st.lon, 'station.lon', -180, 180) } : null;
			s.airports = Array.isArray(p.airports) ? p.airports.map((a) => S(a, 'airports', 3).toUpperCase()) : airportCodes({ lat: s.lat, lon: s.lon });
			const unknown = s.airports.filter((a) => !airport(a));
			if (unknown.length) throw new Fail(`Flughafen unbekannt: ${unknown.join(', ')}`);
			s.confirmed = true;
			await db.save('school', s);
			const budgets = [];
			for (const g of (await db.all<Group>('group')).filter((x) => x.school === s.id)) budgets.push(await budgetFor(db, env, g));
			return { school: s, budgets, run };
		}
	},

	compute_budget: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const lookupUntil = env.now().getTime() + BUDGET_LOOKUP_MS;
			const db = await open(env);
			const groups = p.group != null ? [await db.get<Group>('group', p.group, 'Gruppe')] : await groupsOf(db, await eventOf(db, p));
			const run = await startRun(env, p.run), results = [];
			for (const g of groups) results.push({ ...(await budgetFor(db, env, g, lookupUntil, { run })), budget: g.budget });
			return { results, run };
		}
	},

	search_connections: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), g = await db.get<Group>('group', p.group, 'Gruppe');
			const dirs = p.dir == null ? DIRS : [oneOf(p.dir, 'dir', DIRS)], modes = p.mode == null ? MODES : [oneOf(p.mode, 'mode', MODES)];
			const run = await startRun(env, p.run), results = [];
			const lauf = { run, event: g.event, group: g.id };
			const school = await db.get<School>('school', g.school, 'Schule'), event = await eventOf(db, { event: g.event });
			for (const d of dirs) for (const m of modes) {
				results.push(await search(db, env, g, d, m, lauf));
				if (m === 'bahn') await tariffsForDirection(db, env, g, school, event, d, lauf);
			}
			return { run, group: g.id, results, options: (await db.all<Option>('option')).filter((o) => o.group === g.id && dirs.includes(o.dir) && modes.includes(o.mode)).sort((a, b) => a.dir.localeCompare(b.dir) || a.mode.localeCompare(b.mode) || a.rank - b.rank) };
		}
	},

	fetch_prices: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), o = await db.get<Option>('option', p.option, 'Option');
			const src = p.source == null ? 'formel' : S(p.source, 'source', 40);
			if (!Object.hasOwn(Q, src)) throw new Fail('Werkzeug unbekannt.');
			if (src !== 'formel' && src !== 'tarifregel' && !o.selected && o.violations?.length) {
				throw new Fail(`Diese Verbindung ist nicht machbar (${o.violations.join('; ')}); dafür wird kein Preis abgefragt.`);
			}
			if (src === 'manuell') throw new Fail('Handpreise trägt set_manual_price ein.');
			const run = await startRun(env, p.run);
			const g = await db.get<Group>('group', o.group, 'Gruppe'), s = await db.get<School>('school', o.school, 'Schule'), e = await eventOf(db, { event: o.event });
			if (src === 'tarifregel') {
				const { result, price } = await refreshTariff(db, env, o, g, s, e, { run, event: e.id, group: g.id });
				const unavailable: Price = { total: null, perPerson: null, currency: 'EUR', source: result.quelle, at: result.stand,
					status: 'nicht_verfuegbar', tool: src, note: (result.grund ?? result.kurz).slice(0, 500) };
				return { run, option: o.id, price: price ?? unavailable, prices: o.prices, effective: bestPrice(o), result };
			}
			const input = toolInput(s, e, g, o.dir, o.mode, o.requestedDate);
			if (src === 'formel') {
				input.von = { lat: s.lat!, lon: s.lon!, land: s.country };
				input.nach = { lat: e.lat, lon: e.lon };
			}
			const result = await runTool(env, src, input, { run, event: e.id, group: g.id, job: 'Preisabfrage' });
			const estimate = src === 'formel' ? formulaPrice(result, o.links[0]?.url) : null;
			const price: Price = estimate ?? {
				total: null, perPerson: null, currency: 'EUR', source: result.quelle, at: result.stand,
				status: 'nicht_verfuegbar', tool: src, note: result.grund ?? result.kurz
			};
			if (estimate) {
				const prev = o.prices.find((p) => p.status === 'schaetzung');
				saveEstimate(o, estimate, !!prev && +env.now() - Date.parse(prev.at) < EINST.preise_gueltig_stunden * 3600000);
				await db.save('option', o);
			}
			return { run, option: o.id, price, prices: o.prices, effective: bestPrice(o), result };
		}
	},

	set_manual_price: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), o = await db.get<Option>('option', p.option, 'Option'), n = persons(await db.get<Group>('group', o.group, 'Gruppe'));
			o.prices = o.prices.filter((x) => x.status !== 'manuell');
			if (p.remove !== true) {
				if ((p.total == null) === (p.perPerson == null)) throw new Fail('Entweder total (Betrag gesamt) oder perPerson (Betrag pro Person) angeben.');
				const total = p.total != null ? N(p.total, 'total', 0, 1e6) : Math.round(N(p.perPerson, 'perPerson', 0, 1e5) * n * 100) / 100;
				o.prices.push({
					total, perPerson: Math.round((total / n) * 100) / 100, currency: 'EUR', source: 'Handeingabe', at: env.now().toISOString(), status: 'manuell',
					...(p.note != null ? { note: S(p.note, 'note', 300) } : {}), ...(p.link != null ? { link: S(p.link, 'link', 2000) } : o.links[0] ? { link: o.links[0].url } : {})
				});
			}
			await db.save('option', o);
			return { option: o.id, prices: o.prices, effective: bestPrice(o) };
		}
	},

	compare_event: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const db = await open(env), e = await eventOf(db, p);
			return compare(e, await db.all<School>('school'), await db.all<Group>('group'), await db.all<Option>('option'));
		}
	},

	select_option: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), o = await db.get<Option>('option', p.option, 'Option'), on = p.selected !== false;
			// je Gruppe und Richtung genau ein Vorschlag
			for (const x of (await db.all<Option>('option')).filter((x) => x.group === o.group && x.dir === o.dir && x.selected && x.id !== o.id)) await db.save('option', { ...x, selected: false });
			await db.save('option', { ...o, selected: on });
			return { option: o.id, group: o.group, dir: o.dir, selected: on };
		}
	},

	render_proposal: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const db = await open(env), g = await db.get<Group>('group', p.group, 'Gruppe');
			return { group: g.id, draft: true, text: proposal(await db.get<Event>('event', g.event, 'Projektwoche'), await db.get<School>('school', g.school, 'Schule'), g, await db.all<Option>('option')) };
		}
	},

	export_event: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const db = await open(env), e = await eventOf(db, p);
			const table = exportTable(compare(e, await db.all<School>('school'), await db.all<Group>('group'), await db.all<Option>('option')));
			return { filename: `reisevergleich-${e.id.replace(/^ev-/, '')}.xlsx`, rows: table.length - 1, xlsx: toBase64(writeXlsx('Vergleich', table)) };
		}
	},

	provider_status: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const event = p.event === undefined ? undefined : (await eventOf(await open(env), p)).id;
			const providers = [], snapshot = await statusSnapshot(env, event);
			for (const [id, c] of Object.entries(Q).sort(([, a], [, b]) => a.reihenfolge - b.reihenfolge)) {
				const { state, override, ...info } = await providerInfo(env, id, event, snapshot);
				providers.push({
					id, name: c.name, category: c.kategorie, legal: c.rechtsstatus, order: c.reihenfolge,
					delivers: c.liefert, module: c.modul, runnable: c.lauf, clickOnly: c.nur_auf_klick, default: c.an,
					...info, ...(event ? { override } : {}), cacheHours: c.cache_stunden, example: MODULE[id]?.beispiel ?? null,
					blockedAt: state?.blockedAt ?? null, pausedUntil: state?.pausedUntil ?? null,
					lastError: state?.lastError ?? null, lastAt: state?.lastAt ?? null, attribution: c.nachweis ?? null
				});
			}
			return { providers, contactSet: !!env.contact, settings: EINST, programYears: Object.keys(ERASMUS) };
		}
	},

	provider_run: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const provider = S(p.provider, 'provider', 40);
			if (!Object.hasOwn(Q, provider)) throw new Fail('Werkzeug unbekannt.');
			if (p.fresh !== undefined && typeof p.fresh !== 'boolean') throw new Fail('fresh muss ein Schalter sein.');
			const run = await startRun(env, p.run);
			const event = p.event === undefined ? undefined : (await eventOf(await open(env), p)).id;
			const input = p.input === undefined ? MODULE[provider]?.beispiel ?? MODULE.formel.beispiel : p.input;
			const result = await runTool(env, provider, input as Eingabe, { run, event, fresh: p.fresh === true });
			return { run, result, events: await env.store.runLog(run, 0) };
		}
	},

	run_event: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), e = await eventOf(db, p), t0 = Date.now();
			const run = p.after != null && p.run !== undefined ? runId(p.run) : await startRun(env, p.run);
			if (p.fresh !== undefined && typeof p.fresh !== 'boolean') throw new Fail('fresh muss ein Schalter sein.');
			const only = p.only;
			if (only !== undefined && only !== 'transitous' && only !== 'formel' && only !== 'tarifregel') throw new Fail('Werkzeug kann nicht im Gesamtlauf ausgeführt werden.');
			const limit = p.budgetMs == null ? 40000 : N(p.budgetMs, 'budgetMs', 1000, 100000);
			const groups = p.group === undefined ? await groupsOf(db, e) : [await db.get<Group>('group', p.group, 'Gruppe')];
			if (groups.some((g) => g.event !== e.id)) throw new Fail('Gruppe gehört nicht zur Projektwoche.');
			const schools = await db.all<School>('school');
			const start = p.after == null ? 0 : groups.findIndex((g) => g.id === p.after) + 1;
			const progress = [];
			let next: string | null = null;
			for (let i = start; i < groups.length; i++) {
				if (Date.now() - t0 > limit) { next = groups[i - 1]?.id ?? ''; break; }
				const g = groups[i], lauf = { run, event: e.id, group: g.id, fresh: p.fresh === true };
				const steps: { step: string; ok: boolean; message: string; provider: string; state: Abschluss }[] = [];
				const s = await db.get<School>('school', g.school, 'Schule');
				if (only === 'tarifregel') {
					for (const dir of DIRS) steps.push(await tariffsForDirection(db, env, g, s, e, dir, lauf));
				} else if (only === 'formel') {
					const options = (await db.all<Option>('option')).filter(o => o.group === g.id);
					for (const o of options) {
						if (s.lat == null || s.lon == null) {
							steps.push({ step: `${o.dir}.${o.mode}`, ok: false, message: 'Ort nicht zugeordnet.',
								state: 'uebersprungen', provider: 'formel' });
							continue;
						}
						const result = await runTool(env, 'formel', { ...toolInput(s, e, g, o.dir, o.mode, o.requestedDate),
							von: { lat: s.lat, lon: s.lon, land: s.country }, nach: { lat: e.lat, lon: e.lon }
						}, { ...lauf, job: `Schätzung ${MODE_NAME[o.mode]} ${DIR_NAME[o.dir]}` });
						const price = formulaPrice(result, o.links[0]?.url);
						if (price) { saveEstimate(o, price, true); await db.save('option', o); }
						steps.push({ step: `${o.dir}.${o.mode}`, ok: !!price, message: result.grund ?? result.kurz, state: result.status, provider: 'formel' });
					}
				} else {
					if (s.lat == null) {
						const place = await autoPlace(db, env, s, undefined, lauf);
						steps.push({ step: 'ort', provider: 'transitous', ...place });
					}
					if (!only) {
						const b = s.lat == null || s.lon == null ? { ok: false, message: 'Budget noch nicht berechnet.' } : await budgetFor(db, env, g, 0, lauf);
						steps.push({ step: 'budget', ok: b.ok, message: b.message, state: b.ok ? 'ok' : 'uebersprungen', provider: 'formel' });
					}
					for (const d of DIRS) for (const m of only ? ['bahn', 'fernbus'] as const : MODES) {
						const r = await search(db, env, g, d, m, lauf);
						steps.push({ step: `${d}.${m}`, ok: r.ok, message: r.message, state: r.state, provider: r.provider });
						if (m === 'bahn') steps.push(await tariffsForDirection(db, env, g, s, e, d, lauf));
					}
				}
				progress.push({ group: g.id, school: schools.find((s) => s.id === g.school)?.name ?? g.school,
					index: i + 1, of: groups.length, ok: steps.every((step) => step.ok), steps });
			}
			return { run, event: e.id, done: next === null, after: next, total: groups.length, progress };
		}
	},

	run_log: {
		min: 'viewer', writes: false,
		run: async (env, p) => ({ events: await env.store.runLog(runId(p.run), positiveId(p.after ?? 0, 'after', 0)) })
	},
	log_detail: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const detail = await env.store.logDetail(positiveId(p.id, 'id', 1));
			if (!detail) throw new Fail('Protokolleintrag nicht gefunden.', 404);
			return detail;
		}
	},
	runs: {
		min: 'viewer', writes: false,
		run: async (env, p) => env.store.runs((await eventOf(await open(env), p)).id, positiveId(p.limit ?? 25, 'limit', 1, 100))
	},

	// ---------- nur Oberfläche: Ausschalter und Protokoll ----------
	set_provider: {
		min: 'owner', writes: true,
		run: async (env, p) => {
			const id = S(p.provider, 'provider', 40);
			if (!Object.hasOwn(Q, id)) throw new Fail('Werkzeug unbekannt.');
			const enabled = p.enabled;
			if (enabled !== true && enabled !== false && enabled !== null) throw new Fail('enabled muss true, false oder null sein.');
			if (!Q[id].modul && enabled === true) throw new Fail(`${Q[id].name}: noch kein Modul vorhanden.`);
			const event = p.event === undefined ? null : (await eventOf(await open(env), p)).id;
			await env.store.setProvider(id, enabled, event ?? undefined);
			return { provider: id, enabled, event };
		}
	},
	log: { min: 'viewer', writes: false, run: async (env, p) => ({ entries: await env.store.logs(p.limit == null ? 100 : N(p.limit, 'limit', 1, 500)) }) },
	delete_event: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), e = await eventOf(db, p);
			for (const o of (await db.all<Option>('option')).filter((x) => x.event === e.id)) await db.drop('option', o.id);
			for (const g of await groupsOf(db, e)) await db.drop('group', g.id);
			await db.drop('event', e.id);
			return { event: e.id, deleted: true };
		}
	},
	delete_group: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), g = await db.get<Group>('group', p.group, 'Gruppe');
			for (const o of (await db.all<Option>('option')).filter((x) => x.group === g.id)) await db.drop('option', o.id);
			await db.drop('group', g.id);
			return { group: g.id, deleted: true };
		}
	}
};
