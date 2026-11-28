/**
 * Die Arbeitsschritte des Toolkits. Oberfläche und MCP-Server rufen genau diese Liste auf
 * (über die Edge Function `reise`); es gibt keinen zweiten Weg zu den Daten.
 *
 * Keine KI: Auswahl, Sortierung, Schätzung und Texte folgen den Regeln in config/*.json.
 */
import {
	BELEG_DATEIBYTES, BELEG_MODES, BELEG_STANDARD, BELEGPREIS_STANDARD, BELEG_XLSX,
	belegDatum, belegHash, bestPrice, Fail, FAHRZEUGE, mitStandard, priceError, validate,
	type AnyDoc, type Beleg, type Belegpreis, type Env, type Event, type Fahrzeug, type Group, type Kind,
	type Korrektur, type Leg, type LogState, type Option, type Price, type Road, type School, type Station
} from './modell.ts';
import {
	bookingLinks, geocode, isFlugWerkzeug, isRailStop, MODULE, providerInfo, Q, runId, runTool,
	startRun, statusSnapshot, tresorName, umstiegeText,
	type Abschluss, type Eingabe, type Ergebnis, type FlugAngebote, type FlughafenZiele, type FlugWerkzeug,
	type Itinerary, type Lauf, type Referenzkurs, type RegioJetDaten, type RegioJetVerbindung, type Strasse
} from './quellen.ts';
import {
	addDays, airport, airportsNear, budget, budgetVerlauf, comparisonDate, dayNote, DIRS, EINST, ERASMUS, flightMinutes, flightRestriction, hash, haversine,
	isDate, isTime, localDay, MODES, REGELN, slug, travelDates, violations, zonedToUtc, type Airport, type Dir, type Mode, type Pos
} from './rechnen.ts';
import { fromBase64, parseCsv, readImport, readXlsx, SPALTEN, toBase64, writeXlsx } from './tabelle.ts';
import { compare, exportTable, fmtDate, MODE_NAME, prognose, proposal } from './vergleich.ts';

import { belegAuswertung, belegDateiMedia, belegpreisVollstaendig, belegPunkte, belegStatistik, dublette, findeSchule, findeZiel, loeschfrist, pruefeBelegpreis, rechneBelegpreis } from './belege.ts';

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
			cache.set(kind, new Map(list.map(d => [d.id, mitStandard(kind, d)])));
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

// ---------- Straße: Strecke und Fahrzeit für Pkw und Reisebus ----------
const FAHRZEUG_NAME: Record<Fahrzeug, string> = { pkw: 'Pkw', reisebus: 'Reisebus' };
/** Mit Schlüssel rechnet openrouteservice die Route; sonst bleibt die Abschätzung aus der Luftlinie. */
async function roadFor(db: Db, env: Env, g: Group, s: School, e: Event, lauf: Lauf, only?: string) {
	const steps: { step: string; ok: boolean; message: string; provider: string; state: Abschluss }[] = [];
	for (const fahrzeug of FAHRZEUGE) {
		const modell = `${fahrzeug}_modell`;
		if (only && only !== 'ors_strasse' && only !== modell) continue;
		const step = `strasse.${fahrzeug}`;
		if (s.lat == null || s.lon == null) {
			steps.push({ step, ok: false, message: 'Ort nicht zugeordnet.', state: 'uebersprungen', provider: only ?? modell });
			continue;
		}
		const input: Eingabe = { von: { lat: s.lat, lon: s.lon }, nach: { lat: e.lat, lon: e.lon }, datum: e.arrivalDate, fahrzeug };
		const job = `Straße ${FAHRZEUG_NAME[fahrzeug]}`;
		let tool = 'ors_strasse', result: Ergebnis | null = null;
		if (only !== modell && (only === 'ors_strasse' || !(await providerInfo(env, 'ors_strasse', e.id)).off)) {
			result = await runTool(env, 'ors_strasse', input, { ...lauf, job });
		}
		if (result?.status !== 'ok' && only !== 'ors_strasse') {
			tool = modell;
			result = await runTool(env, modell, input, { ...lauf, job });
		}
		const data = result!.status === 'ok' ? result!.daten as Strasse | null : null;
		if (data) {
			const road: Road = {
				km: data.km, minutes: data.gesamtMin, breakMinutes: data.pausenMin, basis: data.grundlage,
				source: result!.quelle, at: result!.stand, notes: data.hinweise.slice(0, 5)
			};
			// gleiche Werte → alter Stand bleibt (Wiederholbarkeit)
			const prev = g.road?.[fahrzeug];
			if (prev && JSON.stringify({ ...prev, at: '' }) === JSON.stringify({ ...road, at: '' })) road.at = prev.at;
			g.road = { ...g.road, [fahrzeug]: road };
			await db.save('group', g);
		}
		steps.push({ step, ok: !!data, message: result!.grund ?? result!.kurz, state: result!.status, provider: tool });
	}
	return steps;
}

function regiojetAuswahl(o: Option, verbindungen: RegioJetVerbindung[]) {
	const dep = o.dep;
	const zeitzone = o.legs[0]?.fromTz ?? EINST.zeitzone_ziel;
	const zeit = Date.parse(dep ?? '');
	const amReisetag = dep && Number.isFinite(zeit) && localDay(dep, zeitzone) === o.requestedDate;
	const abfahrt = amReisetag ? zeit : NaN;
	let passend: RegioJetVerbindung | undefined;
	let guenstig: RegioJetVerbindung | undefined;
	let abstand = Infinity;
	for (const v of verbindungen) {
		if (!guenstig || v.preisAb < guenstig.preisAb) guenstig = v;
		const diff = Math.abs(Date.parse(v.ab) - abfahrt);
		if (diff <= 10 * 60000 && diff < abstand) {
			passend = v;
			abstand = diff;
		}
	}
	return passend ?? guenstig;
}

async function regiojetAbfrage(db: Db, env: Env, o: Option, g: Group, s: School, e: Event, lauf: Lauf) {
	const job = `RegioJet ${MODE_NAME[o.mode]} ${DIR_NAME[o.dir]}, ${fmtDate(o.requestedDate)}`;
	const result = s.station || (s.lat != null && s.lon != null)
		? await runTool(env, 'regiojet', toolInput(s, e, g, o.dir, o.mode, o.requestedDate, true), { ...lauf, job })
		: {
			status: 'leer', daten: null, quelle: Q.regiojet.name, stand: env.now().toISOString(),
			kurz: 'Ort der Schule nicht zugeordnet.', cache: false, veraltet: false, kosten: 0
		} satisfies Ergebnis;
	const verbindungen = result.status === 'ok' ? (result.daten as RegioJetDaten).verbindungen : [];
	const v = regiojetAuswahl(o, verbindungen);
	const preis: Price = {
		total: null, perPerson: null, currency: 'EUR', source: result.quelle, at: result.stand,
		status: 'nicht_verfuegbar', tool: 'regiojet', note: result.grund ?? result.kurz
	};
	if (!v) return { result, price: preis, state: result.status };

	const n = persons(g);
	const plaetze = v.freiePlaetze === null ? 'freie Plätze unbekannt' : `${v.freiePlaetze} freie Plätze`;
	const knapp = v.freiePlaetze !== null && v.freiePlaetze < n ? `nur ${plaetze} · ` : '';
	const hochgerechnet = n === 1 ? '' : ` auf ${n} hochgerechnet`;
	const tarif = `Ab-Preis für 1 Person (Tarif REGULAR)${hochgerechnet}`;
	preis.note = `${knapp}${tarif}; Abfahrt ${v.ab.slice(11, 16)}, ${plaetze}; Gruppen- und Schülertarife nicht berücksichtigt`;
	preis.perPerson = v.preisAb;
	preis.total = Math.round(v.preisAb * n * 100) / 100;
	preis.status = n === 1 ? 'abgefragt' : 'hochgerechnet';
	if (o.links[0]) preis.link = o.links[0].url;
	const fehler = priceError(preis);
	if (fehler) throw new Fail(fehler);
	o.prices = [...o.prices.filter(p => p.tool !== 'regiojet'), preis];
	await db.save('option', o);
	return { result, price: preis, state: result.status };
}

function flugplanHinweis(daten: FlughafenZiele, ziel: string, stand: string) {
	const route = daten.ziele.find(z => z.iata === ziel);
	const datum = fmtDate(localDay(stand, EINST.zeitzone_ziel));
	const quelle = ` · AeroDataBox, Stand ${datum.slice(0, 6)}${datum.slice(-2)}`;
	if (!route) return `Flugplan: keine Flüge ${daten.flughafen} → ${ziel} in den letzten 7 Tagen${quelle}`;
	const anzahl = route.fluegeProTag.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
	const airlines = route.airlines.length ? ` (${route.airlines.join(', ')})` : '';
	const hinweis = `Flugplan: Ø ${anzahl} Flüge am Tag${airlines}`;
	return hinweis.slice(0, 500 - quelle.length) + quelle;
}

async function flugAbfrage(db: Db, env: Env, o: Option, g: Group, provider: FlugWerkzeug, lauf: Lauf) {
	const start = o.legs.find(leg => leg.kind === 'flug');
	const codes = /^([A-Z]{3})\s*→\s*([A-Z]{3})$/.exec(start?.line.trim() ?? '');
	const job = `Flug ${DIR_NAME[o.dir]}, ${fmtDate(o.requestedDate)}`;
	const result = codes ? await runTool(env, provider, {
		von: { lat: 0, lon: 0, iata: codes[1] }, nach: { lat: 0, lon: 0, iata: codes[2] }, datum: o.requestedDate,
		personen: { jugendliche: g.students, erwachsene: g.adults }
	}, { ...lauf, job }) : {
		status: 'leer', daten: null, quelle: Q[provider].name, stand: env.now().toISOString(),
		kurz: 'Flughäfen der Flugoption fehlen.', cache: false, veraltet: false, kosten: 0
	} satisfies Ergebnis;
	const price: Price = {
		total: null, perPerson: null, currency: 'EUR', source: result.quelle, at: result.stand,
		status: 'nicht_verfuegbar', tool: provider, note: (result.grund ?? result.kurz).slice(0, 500)
	};
	if (provider === 'aerodatabox') {
		const daten = result.daten as FlughafenZiele | null;
		if (codes && daten && (result.status === 'ok' || result.status === 'leer')) {
			price.note = flugplanHinweis(daten, codes[2], result.stand);
			o.source.note = price.note;
			await db.save('option', o);
		}
		return { result, price, state: result.status };
	}

	const daten = result.daten as FlugAngebote | null;
	if (daten?.testmodus) {
		price.note = 'Duffel läuft im Testmodus – keine echten Preise.';
		const behalten = o.prices.filter(p => p.tool !== provider);
		if (behalten.length !== o.prices.length) {
			o.prices = behalten;
			await db.save('option', o);
		}
		return { result, price, state: 'leer' as const };
	}
	const angebot = result.status === 'ok' ? daten?.angebote[0] : null;
	if (!angebot || !daten) return { result, price, state: result.status };

	const n = persons(g);
	const abgerufen = daten.abgefragtePersonen;
	let perPerson: number | null = angebot.proPerson;
	let umrechnung = '';
	if (angebot.waehrung !== 'EUR') {
		const nullpunkt = { lat: 0, lon: 0 };
		const kurs = await runTool(env, 'ezb_kurs', {
			von: nullpunkt, nach: nullpunkt, datum: today(env), waehrung: angebot.waehrung
		}, { ...lauf, job: 'Referenzkurs' });
		const data = kurs.status === 'ok' ? kurs.daten as Referenzkurs | null : null;
		perPerson = data ? Math.round(angebot.proPerson / data.kurs * 100) / 100 : null;
		if (data) {
			const ursprung = angebot.proPerson.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
			umrechnung = `umgerechnet aus ${ursprung} ${angebot.waehrung} je Person zum EZB-Kurs vom ${fmtDate(data.kursDatum)}`;
		}
	}
	if (o.links[0]) price.link = o.links[0].url;
	if (perPerson === null) {
		price.note = `Kein EZB-Referenzkurs für ${angebot.waehrung} gefunden.`;
	} else {
		price.perPerson = perPerson;
		price.total = Math.round(perPerson * n * 100) / 100;
		price.status = abgerufen === n ? 'abgefragt' : 'hochgerechnet';
		const personText = abgerufen === 1 ? 'Person' : 'Personen';
		const hochgerechnet = `Preis für ${abgerufen} ${personText} abgefragt und auf ${n} hochgerechnet; `
			+ 'Verfügbarkeit für die ganze Gruppe nicht geprüft';
		price.note = [umrechnung, price.status === 'hochgerechnet' ? hochgerechnet : '', angebot.airline,
			angebot.fluege.join(', '), umstiegeText(angebot.umstiege)].filter(Boolean).join(' · ').slice(0, 500);
	}
	const invalid = priceError(price);
	if (invalid) throw new Fail(invalid);
	o.prices = [...o.prices.filter(p => p.tool !== provider), price];
	await db.save('option', o);
	return { result, price, state: perPerson === null ? 'leer' as const : result.status };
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


// ---------- Belege ----------
const BELEG_LIMIT = 1000;
const PREIS_LIMIT = 2000;
const BELEG_FELDER = ['bezeichnung', 'typ', 'seiten', 'summe', 'waehrung', 'status', 'abzug', 'anmerkung', 'lesefehler'] as const;
const PREIS_FELDER = ('id beleg seite school event ziel dir mode von nach betrag waehrung kurs jugendliche erwachsene '
	+ 'tarif gruppentarif buchungsdatum reisedatum herkunft felder geprueft notiz route besonderheit besonderheitText zaehlt').split(' ');
const BELEG_SPALTEN = ('schule ort land ziel richtung verkehrsmittel von nach betrag waehrung jugendliche erwachsene tarif '
	+ 'gruppentarif buchungsdatum reisedatum buchungsnummer seite').split(' ');
const belegOf = (db: Db, id: unknown) => db.get<Beleg>('beleg', id, 'Beleg');
const DATEI_ARTEN = ['pdf', 'bild', 'email', 'excel'] as const;
const DATEI_ABRUF_SEKUNDEN = 300;

async function belegDateiHash(bytes: Uint8Array<ArrayBuffer>) {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function entferneVerwaisteDateien(env: Env, belege: readonly Beleg[]) {
	try {
		const registriert = new Set(belege.map((beleg) => beleg.sha256));
		const grenze = env.now().getTime() - 3600_000;
		const hashes = (await env.files.list()).filter(file => !registriert.has(file.sha256) && Date.parse(file.at) < grenze)
			.map(file => file.sha256);
		if (hashes.length) await env.files.remove(hashes);
	} catch {
		// Das Aufräumen läuft beim nächsten Upload erneut.
	}
}

function stufe(env: Env, lauf: Lauf, beleg: Beleg) {
	return (name: string, state: LogState, summary: string, start: number) => env.store.log({
		run: lauf.run, event: lauf.event ?? null, group: lauf.group ?? null, provider: 'belege_historie',
		job: `Beleg ${beleg.bezeichnung}: ${name}`, state, summary, ms: Math.max(0, Date.now() - start),
		costCents: 0, cached: false
	});
}

async function buchungHash(raw: unknown): Promise<string | null> {
	if (raw === null || raw === '') return null;
	const nummer = S(raw, 'Buchungsnummer', 300).replace(/\s+/g, '').toUpperCase();
	return belegDateiHash(new TextEncoder().encode(nummer));
}

const SCHULE_OFFEN = 'Schule nicht zugeordnet';
const ZIEL_OFFEN = 'Zielort nicht zugeordnet';

const KORREKTUR_PREISFELDER = [
	'school', 'event', 'ziel', 'dir', 'mode', 'von', 'nach', 'betrag', 'waehrung', 'jugendliche', 'erwachsene',
	'tarif', 'gruppentarif', 'buchungsdatum', 'reisedatum', 'seite', 'route', 'besonderheit', 'zaehlt'
] as const;
const KORREKTUR_BELEGFELDER = ['typ', 'summe', 'waehrung', 'abzug'] as const;

function korrektur(
	beleg: Beleg, preis: Belegpreis | null, art: Korrektur['art'], feld: string | null,
	vorher: Korrektur['vorher'], nachher: Korrektur['nachher'], konfidenz: number | null = null
): Korrektur {
	const alteHinweise = art === 'feld' || art === 'geloescht' ? preis?.hinweise ?? [] : [];
	const hinweise = alteHinweise.slice(0, 10).map(hinweis => {
		// Der Plausibilitätshinweis kann die frei formulierte Beschreibung enthalten.
		if (preis?.besonderheitText && hinweis.startsWith(`Besonderheit (${preis.besonderheitText}):`)) {
			return 'Besonderheit: prüfen, ob der Preis in die Auswertung gehört';
		}
		return hinweis;
	});
	return {
		beleg: beleg.id, preis: preis?.id ?? null, art, feld, vorher, nachher, konfidenz, hinweise,
		herkunft: preis?.herkunft ?? 'ki', belegTyp: beleg.typ
	};
}

function korrekturPreiswerte(preis: Belegpreis) {
	const { dir, mode, betrag, waehrung } = preis;
	return { dir, mode, betrag, waehrung };
}

function korrekturenAmPreis(
	beleg: Beleg, alt: Belegpreis, neu: Belegpreis, eingabe: Partial<Belegpreis>
): Korrektur[] {
	if (alt.herkunft === 'hand') return [];
	return KORREKTUR_PREISFELDER.flatMap(feld => {
		if (eingabe[feld] === undefined) return [];
		const lesefeld = feld === 'dir' ? 'richtung' : feld === 'mode' ? 'verkehrsmittel' : feld;
		const konfidenz = alt.felder[lesefeld]?.konfidenz ?? null;
		if (feld === 'ziel') {
			const a = alt.ziel, b = neu.ziel;
			if (a?.name === b?.name && a?.lat === b?.lat && a?.lon === b?.lon) return [];
			return [korrektur(beleg, alt, 'feld', feld, a?.name ?? null, b?.name ?? null, konfidenz)];
		}
		if (alt[feld] === neu[feld]) return [];
		return [korrektur(beleg, alt, 'feld', feld, alt[feld], neu[feld], konfidenz)];
	});
}

async function protokolliereKorrekturen(env: Env, eintraege: Korrektur[]) {
	if (!eintraege.length) return;
	try {
		await env.store.correctionAdd?.(eintraege);
	} catch {
		console.error('Belegkorrekturen konnten nicht protokolliert werden.');
	}
}

async function fuelleGeschwisterpreise(db: Db, env: Env, beleg: Beleg, fare: Belegpreis, lauf: Lauf) {
	if (!fare.school && !fare.ziel) return;
	const fundstelle = { fundstelle: 'wie ein anderer Preis dieses Belegs', konfidenz: 0.9 };
	const preise = (await db.all<Belegpreis>('belegpreis'))
		.filter(p => p.beleg === beleg.id && p.id !== fare.id && !p.geprueft);
	for (const preis of preise) {
		const schule = fare.school && !preis.school;
		const ziel = fare.ziel && !preis.ziel;
		if (!schule && !ziel) continue;
		const ergaenzung = {
			id: preis.id,
			...(schule ? { school: fare.school } : {}),
			...(ziel ? { ziel: fare.ziel, event: fare.event } : {}),
			felder: {
				...preis.felder,
				...(schule ? { school: fundstelle } : {}),
				...(ziel ? { event: fundstelle } : {})
			}
		};
		await speichereBelegpreis(db, env, beleg, { fare: ergaenzung }, { ...lauf }, { ohneDublette: true });
	}
}

function mitAktuellemZielhinweis(fare: Belegpreis): Belegpreis {
	const alt = 'Projektwoche nicht zugeordnet';
	if (!fare.hinweise.includes(alt)) return fare;
	const hinweise = fare.hinweise.filter(hinweis => hinweis !== alt);
	if (!fare.ziel && !hinweise.includes(ZIEL_OFFEN)) hinweise.push(ZIEL_OFFEN);
	return { ...fare, hinweise };
}
function belegHinweise(fare: Belegpreis, beleg: Beleg, preise: readonly Belegpreis[]): string[] {
	const hinweise = pruefeBelegpreis(fare, { beleg, alleDesBelegs: preise });
	if (fare.zaehlt !== false && !fare.school) hinweise.push(fare.hinweise.find(text => text.startsWith(`${SCHULE_OFFEN} (`)) ?? SCHULE_OFFEN);
	if (fare.zaehlt !== false && !fare.ziel) hinweise.push(ZIEL_OFFEN);
	return hinweise;
}

type Zuordnung = { schule?: string; ort?: string; land?: string; projekt?: string; anreisetag?: string };
function zuordnungVon(p: P): Zuordnung | null {
	if (p.zuordnung === undefined) return null;
	const z = p.zuordnung as P;
	const keys = ['schule', 'ort', 'land', 'projekt', 'anreisetag'] as const;
	if (!z || typeof z !== 'object' || Array.isArray(z) || Object.keys(z).some(key => !keys.some(k => k === key))) {
		throw new Fail('Zuordnungsmerkmale ungültig.');
	}
	const werte = (k: typeof keys[number]) => z[k] == null || z[k] === '' ? undefined : S(z[k], k, 120);
	const land = werte('land')?.toUpperCase(), anreisetag = werte('anreisetag');
	if (land && !/^[A-Z]{2}$/.test(land)) throw new Fail('Land braucht einen zweistelligen Ländercode.');
	if (anreisetag && !belegDatum(anreisetag)) throw new Fail('Anreisetag ungültig.');
	return { schule: werte('schule'), ort: werte('ort'), land, projekt: werte('projekt'), anreisetag };
}

async function weiseBelegpreisZu(db: Db, fare: Belegpreis, input: Partial<Belegpreis>, p: P, tabellenZiel?: string) {
	const z = zuordnungVon(p);
	if (p.personenOffen !== undefined && typeof p.personenOffen !== 'boolean') throw new Fail('personenOffen muss ein Schalter sein.');
	const abzug = p.abzug == null ? null : N(p.abzug, 'Abzug der Teilnahmebeiträge', 0, 1e6);
	const gesamt = p.personenGesamt == null ? null : N(p.personenGesamt, 'Gesamtzahl der Reisenden', 1, 80);
	if (gesamt !== null && !Number.isInteger(gesamt)) throw new Fail('Gesamtzahl der Reisenden muss eine ganze Zahl sein.');
	const feld = (key: string, fundstelle: string, konfidenz: number) => {
		if (fare.felder && typeof fare.felder === 'object' && !Array.isArray(fare.felder)) {
			fare.felder = { ...fare.felder, [key]: { fundstelle: fundstelle.slice(0, 200), konfidenz } };
		}
	};
	if (z && input.school === undefined && !fare.school) {
		const match = findeSchule(await db.all<School>('school'), { id: z.schule, name: z.schule, ort: z.ort, land: z.land });
		if (match.school) {
			fare.school = match.school.id;
			feld('school', match.grund, match.konfidenz);
		} else {
			fare.hinweise = [`${SCHULE_OFFEN} (${match.grund})`];
		}
	}
	if (z && input.event === undefined && input.ziel === undefined && !fare.event && !fare.ziel) {
		const match = findeZiel(await db.all<Event>('event'), {
			projekt: z.projekt, ziel: tabellenZiel ?? fare.nach, anreisetag: z.anreisetag
		});
		if (match) {
			fare.event = match.event;
			fare.ziel = match.ziel;
			feld('event', match.grund, match.konfidenz);
		}
	}
	if (p.personenOffen !== true) return;
	const gruppe = fare.school && fare.event
		? (await db.all<Group>('group')).find(g => g.school === fare.school && g.event === fare.event) : null;
	const beitrag = EINST.teilnahmebeitrag_eur;
	const anzahl = abzug === null ? 0 : Math.round(abzug / beitrag);
	if (gesamt !== null) {
		// Die Zahl im Beleg bestimmt den Preis je Person; offen ist höchstens die Aufteilung.
		const zahlende = abzug === null ? null : Math.min(gesamt, anzahl);
		fare.jugendliche = Math.min(60, zahlende ?? gesamt);
		fare.erwachsene = Math.min(20, gesamt - fare.jugendliche);
		const quelle = zahlende === null ? `${gesamt} Reisende laut Beleg, Aufteilung in Jugendliche und Begleitungen offen`
			: `${gesamt} Reisende laut Beleg, Aufteilung aus Teilnahmebeiträgen (${abzug!.toLocaleString('de-DE')} € ÷ ${beitrag.toLocaleString('de-DE')} €)`;
		feld('jugendliche', quelle, 0.85);
		feld('erwachsene', quelle, 0.85);
	} else if (gruppe) {
		fare.jugendliche = gruppe.students;
		fare.erwachsene = gruppe.adults;
		feld('jugendliche', 'aus der Gruppe der Projektwoche', 0.6);
		feld('erwachsene', 'aus der Gruppe der Projektwoche', 0.6);
	} else if (abzug !== null && anzahl >= 1 && anzahl <= 60) {
		fare.jugendliche = anzahl;
		fare.erwachsene = 0;
		const quelle = `aus Teilnahmebeiträgen (${abzug.toLocaleString('de-DE')} € ÷ ${beitrag.toLocaleString('de-DE')} €), Begleitungen nicht enthalten`;
		feld('jugendliche', quelle, 0.5);
		feld('erwachsene', quelle, 0.5);
	}
}

function belegMitStatus(beleg: Beleg, status: Beleg['status'], now: Date): Beleg {
	return status === 'fertig' ? { ...beleg, status, erledigtAm: beleg.erledigtAm ?? now.toISOString(), lesefehler: null }
		: { ...beleg, status, erledigtAm: null };
}

async function aktualisiereBeleg(db: Db, env: Env, beleg: Beleg, statusNeu = true) {
	const preise = (await db.all<Belegpreis>('belegpreis')).filter((f) => f.beleg === beleg.id);
	const verworfen = beleg.status === 'verworfen';
	for (const f of preise) {
		if (verworfen) f.geprueft = false;
		// Unvollständiger geprüfter Altbestand soll das Aktualisieren der anderen Preise nicht abbrechen.
		if (f.geprueft && f.zaehlt !== false && !belegpreisVollstaendig(f)) continue;
		f.hinweise = belegHinweise(f, beleg, preise);
		await db.save('belegpreis', f);
	}
	if (statusNeu && !verworfen) {
		const status = preise.length === 0 ? 'neu' : preise.every((f) => f.geprueft) ? 'fertig' : 'pruefen';
		await db.save('beleg', belegMitStatus(beleg, status, env.now()));
	}
}

async function speichereBelegpreis(
	db: Db, env: Env, beleg: Beleg, p: P, lauf: Lauf,
	{ tabellenZiel, ohneDublette = false }: { tabellenZiel?: string; ohneDublette?: boolean } = {}
) {
	const log = stufe(env, lauf, beleg);
	let start = Date.now();
	const input = p.fare as Partial<Belegpreis>;
	let fare: Belegpreis;
	let geprueft: boolean;
	let old: Belegpreis | undefined;
	try {
		if (!input || typeof input !== 'object' || Array.isArray(input)
			|| Object.keys(input).some((key) => !PREIS_FELDER.includes(key))) throw new Fail('Belegpreis enthält unbekannte Felder.');
		if (input.id !== undefined) old = await db.get<Belegpreis>('belegpreis', input.id, 'Belegpreis');
		if (old && old.beleg !== beleg.id) throw new Fail('Belegpreis gehört zu einem anderen Beleg.');
		if (!old && (await db.all('belegpreis')).length >= PREIS_LIMIT) throw new Fail('Höchstens 2000 Belegpreise je Arbeitsbereich.');
		const defaults = {
			id: `bp-${crypto.randomUUID()}`, seite: null, school: null, event: null, ziel: null,
			von: '', nach: '', waehrung: 'EUR', tarif: '', gruppentarif: null, buchungsdatum: null,
			herkunft: 'hand', felder: {}, notiz: '', geprueft: false, ...BELEGPREIS_STANDARD
		};
		const gleicherKurs = old && (input.waehrung === undefined || input.waehrung === old.waehrung);
		const manuellerKurs = input.kurs === undefined && gleicherKurs && old?.kursQuelle === 'von Hand' ? old.kurs : input.kurs;
		const booking = p.bookingNumber === undefined ? old?.buchungHash ?? null : await buchungHash(p.bookingNumber);
		fare = {
			...defaults, ...old, ...input, beleg: beleg.id,
			school: input.school === undefined ? old?.school ?? null : input.school,
			event: input.event === undefined ? old?.event ?? null : input.event,
			ziel: input.ziel === undefined ? old?.ziel ?? null : input.ziel,
			zaehlt: input.zaehlt === undefined ? old?.zaehlt ?? (input.besonderheit !== 'lehrerwechsel') : input.zaehlt,
			kurs: manuellerKurs === undefined ? null : manuellerKurs,
			kursDatum: null, kursQuelle: null, buchungHash: booking, betragEur: null, proPersonEur: null,
			km: null, vorlaufTage: null, hinweise: input.school === undefined ? old?.hinweise ?? [] : [],
			at: env.now().toISOString()
		} as Belegpreis;
		geprueft = fare.geprueft;
		if (typeof geprueft !== 'boolean') throw new Fail('geprueft muss ein Schalter sein.');
		if (geprueft && beleg.status === 'verworfen') throw new Fail('Der Beleg ist verworfen.');
		fare.geprueft = false;
		await weiseBelegpreisZu(db, fare, input, p, tabellenZiel);
		const why = validate('belegpreis', fare);
		if (why) throw new Fail(why);
	} catch (err) {
		await log('Felder', 'fehler', 'Belegpreis konnte nicht übernommen werden', start);
		throw err;
	}
	await log('Felder', 'ok', 'Preisfelder geprüft', start);
	start = Date.now();
	const preise = await db.all<Belegpreis>('belegpreis');
	if (!ohneDublette) {
		const duplicate = dublette(preise, fare);
		if (duplicate && p.allowDuplicate !== true) {
			await log('Dublette', 'fehler', `Mögliche Dublette von ${duplicate.id}`, start);
			throw new Fail(`Mögliche Dublette von ${duplicate.id}.`, 409);
		}
		await log('Dublette', duplicate ? 'ok' : 'leer', duplicate ? 'Dublette bestätigt' : 'Keine Dublette gefunden', start);
	}
	start = Date.now();
	let school: School | null;
	try {
		school = fare.school ? await db.get<School>('school', fare.school, 'Schule') : null;
		const event = fare.event ? await db.get<Event>('event', fare.event, 'Projektwoche') : null;
		if (input.ziel === undefined && event && (!fare.ziel || input.event !== undefined && old?.event !== event.id)) {
			fare.ziel = { name: event.place, lat: event.lat, lon: event.lon };
		}
		lauf.event = event?.id;
	} catch (err) {
		await log('Zuordnung', 'fehler', 'Zuordnung ungültig', start);
		throw err;
	}
	await log('Zuordnung', school && fare.ziel ? 'ok' : 'leer',
		school && fare.ziel ? 'Schule und Zielort zugeordnet' : 'Schule oder Zielort offen', start);
	start = Date.now();
	const datum = fare.buchungsdatum ?? fare.reisedatum;
	if (fare.kurs !== null) {
		fare.kursDatum = datum;
		fare.kursQuelle = 'von Hand';
	} else if (fare.waehrung !== 'EUR') {
		const nullpunkt = { lat: 0, lon: 0 };
		const result = await runTool(env, 'ezb_kurs', { von: nullpunkt, nach: nullpunkt, datum, waehrung: fare.waehrung },
			{ ...lauf, job: 'Referenzkurs' });
		if (result.status === 'ok' && result.daten) {
			const kurs = result.daten as Referenzkurs;
			fare.kurs = kurs.kurs;
			fare.kursDatum = kurs.kursDatum;
			fare.kursQuelle = result.quelle;
		}
	}
	Object.assign(fare, rechneBelegpreis(fare, { school, ziel: fare.ziel, kurs: fare.kurs }));
	const eigenePreise = preise.filter((f) => f.beleg === beleg.id && f.id !== fare.id);
	fare.hinweise = belegHinweise(fare, beleg, [...eigenePreise, fare]);
	fare.geprueft = geprueft;
	const why = validate('belegpreis', fare);
	await log('Plausibilität', why ? 'fehler' : 'ok', why ?? `${fare.hinweise.length} Hinweise`, start);
	if (why) throw new Fail(why);
	await db.save('belegpreis', fare);
	return fare;
}

function tabellenDatum(value: string): string {
	const date = value.replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, '$3-$2-$1');
	if (!belegDatum(date)) throw new Fail('Reise- oder Buchungsdatum ungültig.');
	return date;
}

function tabellenZahl(value: string, name: string): number {
	if (!/^\d+(?:[.,]\d+)?$/.test(value)) throw new Fail(`${name} fehlt oder ist ungültig.`);
	return Number(value.replace(',', '.'));
}

async function importiereBelege(db: Db, env: Env, beleg: Beleg, p: P, lauf: Lauf) {
	const log = stufe(env, lauf, beleg);
	const start = Date.now();
	let gespeichert: Uint8Array | null = null;
	if (typeof p.csv !== 'string' && typeof p.xlsx !== 'string') {
		if (beleg.art !== 'excel' || !beleg.datei) throw new Fail('Zu diesem Beleg ist keine Tabelle gespeichert.', 404);
		gespeichert = await env.files.read(beleg.sha256);
		if (!gespeichert) throw new Fail('Zu diesem Beleg ist keine Tabelle gespeichert.', 404);
	}
	let table: string[][];
	try {
		if (gespeichert) table = beleg.datei?.media === BELEG_XLSX
			? await readXlsx(gespeichert) : parseCsv(new TextDecoder('utf-8', { fatal: true }).decode(gespeichert));
		else if (typeof p.csv === 'string') table = parseCsv(p.csv);
		else table = await readXlsx(fromBase64(p.xlsx as string));
	} catch {
		await log('Tabelle lesen', 'fehler', 'Tabelle konnte nicht gelesen werden', start);
		throw new Fail('Tabelle konnte nicht gelesen werden. Erwartet CSV oder Excel (Base64).');
	}
	const norm = (s: string) => s.trim().toLowerCase();
	const header = (table[0] ?? []).map(norm);
	const cols = new Map(BELEG_SPALTEN.map((col) => [col, header.indexOf(col)]));
	const missing = ['richtung', 'verkehrsmittel', 'betrag', 'jugendliche', 'erwachsene', 'reisedatum']
		.filter((col) => cols.get(col) === -1);
	if (missing.length) {
		const message = `Kopfzeile: Spalte fehlt: ${missing.join(', ')}.`;
		await log('Tabelle lesen', 'fehler', message, start);
		return { created: 0, errors: [{ line: 1, message }] };
	}
	if (table.length > PREIS_LIMIT + 1 || (await db.all('belegpreis')).length >= PREIS_LIMIT) {
		await log('Tabelle lesen', 'fehler', 'Höchstens 2000 Belegpreise je Arbeitsbereich', start);
		throw new Fail('Höchstens 2000 Belegpreise je Arbeitsbereich.');
	}
	await log('Tabelle lesen', 'ok', `${table.length - 1} Tabellenzeilen`, start);
	const errors: { line: number; message: string }[] = [];
	let created = 0;
	for (let i = 1; i < table.length; i++) {
		const cells = table[i], line = i + 1, rowStart = Date.now();
		if (cells.every((value) => !value.trim())) continue;
		const v = (col: string) => (cells[cols.get(col)!] ?? '').trim();
		let fare: Partial<Belegpreis>;
		try {
			const gruppentarif = norm(v('gruppentarif'));
			if (!['', '1', '0', 'ja', 'nein', 'true', 'false'].includes(gruppentarif)) throw new Fail('Gruppentarif ungültig.');
			fare = {
				beleg: beleg.id,
				dir: oneOf(norm(v('richtung')), 'Richtung', [...DIRS, 'beide'] as const),
				mode: oneOf(norm(v('verkehrsmittel')), 'Verkehrsmittel', BELEG_MODES),
				von: v('von'), nach: v('nach'), betrag: tabellenZahl(v('betrag'), 'Betrag'),
				waehrung: v('waehrung').toUpperCase() || 'EUR', jugendliche: tabellenZahl(v('jugendliche'), 'Jugendliche'),
				erwachsene: tabellenZahl(v('erwachsene'), 'Erwachsene'), tarif: v('tarif'),
				gruppentarif: gruppentarif ? ['1', 'ja', 'true'].includes(gruppentarif) : null,
				buchungsdatum: v('buchungsdatum') ? tabellenDatum(v('buchungsdatum')) : null,
				reisedatum: tabellenDatum(v('reisedatum')), seite: v('seite') ? tabellenZahl(v('seite'), 'Seite') : null,
				herkunft: 'tabelle', geprueft: false, felder: Object.fromEntries(BELEG_SPALTEN.filter((col) => cols.get(col)! >= 0)
					.map((col) => [col, { fundstelle: `Zeile ${line}, Spalte ${col}`, konfidenz: 1 }]))
			};
		} catch (err) {
			if (!(err instanceof Fail)) throw err;
			await log('Felder', 'fehler', `Ungültige Werte in Zeile ${line}`, rowStart);
			errors.push({ line, message: err.message });
			continue;
		}
		try {
			const zuordnung = { schule: v('schule'), ort: v('ort'), land: v('land') };
			await speichereBelegpreis(db, env, beleg, { fare, bookingNumber: v('buchungsnummer'), zuordnung }, { ...lauf }, { tabellenZiel: v('ziel') });
			created++;
		} catch (err) {
			if (!(err instanceof Fail)) throw err;
			errors.push({ line, message: err.message });
		}
	}
	if (created) await aktualisiereBeleg(db, env, beleg);
	return { created, errors };
}

function kurzEuro(value: number): string {
	return value.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function historyForMode(db: Db, env: Env, g: Group, school: School, event: Event, dir: Dir, mode: Mode, lauf: Lauf, option?: Option) {
	const provider = 'belege_historie';
	const job = `Belegpreise ${MODE_NAME[mode]} ${DIR_NAME[dir]}`;
	let result: Ergebnis;
	if (school.lat == null || school.lon == null) {
		result = { status: 'uebersprungen', daten: null, quelle: Q[provider].name, stand: env.now().toISOString(),
			kosten: 0, kurz: 'Ort nicht zugeordnet', cache: false, veraltet: false };
		await env.store.log({ run: lauf.run, event: event.id, group: g.id, provider, job,
			state: result.status, summary: result.kurz, ms: 0, costCents: 0, cached: false });
	} else {
		const date = option?.requestedDate ?? (dir === 'hin' ? event.arrivalDate : event.departureDate);
		result = await runTool(env, provider, toolInput(school, event, g, dir, mode, date), { ...lauf, job });
	}
	const data = result.daten as ReturnType<typeof belegStatistik>;
	const ebene = data?.ebene === 'relation' ? 'Relation'
		: `Land ${school.country} × ${MODE_NAME[mode]}, ${data?.satzJeKm?.toLocaleString('de-DE', { maximumFractionDigits: 3 })} €/km`;
	const price: Price | null = result.status === 'ok' && data ? {
		status: 'beleg', tool: provider, source: `Belege: ${data.anzahl} Belege ab ${data.aeltestesJahr} (${ebene})`,
		total: Math.round(data.median * persons(g)), perPerson: data.median, currency: 'EUR', at: result.stand,
		note: `Spanne ${kurzEuro(data.p25)}–${kurzEuro(data.p75)} € je Person (25.–75. Perzentil)`
	} : null;
	const options = option ? [option] : (await db.all<Option>('option'))
		.filter((o) => o.group === g.id && o.dir === dir && o.mode === mode);
	for (const o of options) {
		o.prices = o.prices.filter((p) => p.status !== 'beleg');
		if (price) o.prices.push(price);
		await db.save('option', o);
	}
	const step = { step: `beleg.${dir}.${mode}`, provider, state: result.status,
		ok: result.status === 'ok' || result.status === 'leer', message: result.grund ?? result.kurz };
	return { result, price, step };
}

export const TOOLS: Record<string, Tool> = {
	list_events: {
		min: 'viewer', writes: false,
		run: async (env) => {
			const db = await open(env), groups = await db.all<Group>('group');
			return (await db.all<Event>('event')).sort((a, b) => a.arrivalDate.localeCompare(b.arrivalDate)).map((e) => {
				const mine = groups.filter((g) => g.event === e.id);
				return { ...e, loeschfrist: loeschfrist(e), schools: mine.length, persons: mine.reduce((s, g) => s + persons(g), 0) };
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
				programYear: v('programYear', isDate(arrivalDate) ? +arrivalDate.slice(0, 4) : 0), flightFromHours: v('flightFromHours', EINST.flug_ab_bahn_stunden), tz: v('tz', EINST.zeitzone_ziel),
				...(v('schlusszahlung') === undefined ? {} : { schlusszahlung: v('schlusszahlung') }),
				...(v('zuschussBis60000') === undefined ? {} : { zuschussBis60000: v('zuschussBis60000') })
			};
			if (!ERASMUS[String(e.programYear)]) throw new Fail(`Für das Programmjahr ${e.programYear} gibt es keine Pauschalen-Datei (vorhanden: ${Object.keys(ERASMUS).join(', ')}).`);
			if (!isTime(e.latestArrival) || !isTime(e.earliestDeparture)) throw new Fail('Späteste Ankunft und früheste Abfahrt als HH:MM.');
			await db.save('event', e);
			if (old && (old.lat !== e.lat || old.lon !== e.lon || old.programYear !== e.programYear)) {
				for (const g of await groupsOf(db, e)) await budgetFor(db, env, g, 0);
			}
			return { ...e, loeschfrist: loeschfrist(e) };
		}
	},

	receipt_upload: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const sha256 = p.sha256;
			if (!belegHash(sha256)) throw new Fail('SHA-256 des Belegs ungültig.');
			oneOf(p.art, 'Belegart', DATEI_ARTEN);
			positiveId(p.bytes, 'Dateigröße (höchstens 11 MiB)', 1, BELEG_DATEIBYTES);
			const db = await open(env), belege = await db.all<Beleg>('beleg');
			await entferneVerwaisteDateien(env, belege);
			const beleg = belege.find((b) => b.sha256 === sha256);
			if (beleg?.datei) return { duplicate: true, beleg };
			return { duplicate: false, upload: await env.files.uploadToken(sha256) };
		}
	},

	receipt_add: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const sha256 = p.sha256;
			if (!belegHash(sha256)) throw new Fail('SHA-256 des Belegs ungültig.');
			const art = oneOf(p.art, 'Belegart', DATEI_ARTEN);
			const db = await open(env), start = Date.now(), run = await startRun(env, p.run);
			const belege = await db.all<Beleg>('beleg');
			const duplicate = belege.find((b) => b.sha256 === sha256);
			const bytes = await env.files.read(sha256);
			if (!bytes) throw new Fail('Die Datei ist nicht hochgeladen.');
			const media = bytes.length > 0 && bytes.length <= BELEG_DATEIBYTES
				? belegDateiMedia(duplicate?.datei ? duplicate.art : art, bytes) : null;
			if (!media || sha256 !== await belegDateiHash(bytes.slice())) {
				await env.files.remove([sha256]);
				throw new Fail('Die hochgeladene Datei passt nicht zur Prüfsumme oder zum Dateityp.');
			}
			if (duplicate?.datei) {
				await stufe(env, { run }, duplicate)('Dublette', 'leer', `Dublette von ${duplicate.bezeichnung}`, start);
				return { duplicate: true, beleg: duplicate };
			}
			if (!duplicate && belege.length >= BELEG_LIMIT) throw new Fail('Höchstens 1000 Belege je Arbeitsbereich.');
			const datei = { media, bytes: bytes.length };
			const beleg = duplicate ? { ...duplicate, art, datei, abzug: duplicate.abzug ?? null } : {
				id: `blg-${sha256}`, sha256, art, ...BELEG_STANDARD, datei, typ: p.typ ?? 'unbekannt',
				bezeichnung: p.bezeichnung ?? `Beleg ${sha256.slice(0, 8)}`, seiten: p.seiten ?? null,
				eingang: env.now().toISOString(), summe: p.summe ?? null, waehrung: p.waehrung ?? null, status: 'neu'
			} as Beleg;
			await db.save('beleg', beleg);
			const log = stufe(env, { run }, beleg);
			const mb = (bytes.length / 1e6).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
			await log('Hochladen', 'ok', `${mb} MB geprüft und abgelegt`, start);
			await log('Dublette', 'ok', duplicate ? 'Datei nachgetragen' : 'Beleg angelegt', start);
			for (const name of ['Text lesen', 'Schwärzen']) {
				await log(name, 'uebersprungen', 'nicht eingerichtet', Date.now());
			}
			if (duplicate) return { duplicate: false, attached: true, beleg };
			return { duplicate: false, beleg, run };
		}
	},

	receipt_file: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const beleg = await belegOf(await open(env), p.beleg);
			if (!beleg.datei) throw new Fail('Zu diesem Beleg ist keine Datei gespeichert.', 404);
			const target = await env.files.viewToken(beleg.sha256, DATEI_ABRUF_SEKUNDEN);
			return { ...target, ...beleg.datei, expires: DATEI_ABRUF_SEKUNDEN };
		}
	},

	receipt_update: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), old = await belegOf(db, p.beleg), run = await startRun(env, p.run);
			const start = Date.now();
			const changes = Object.fromEntries(BELEG_FELDER.filter((key) => p[key] !== undefined).map((key) => [key, p[key]]));
			const update = { ...old, ...changes };
			const beleg = belegMitStatus(update, update.status, env.now());
			try {
				const fehler = validate('beleg', update);
				if (fehler) throw new Fail(fehler);
				await db.save('beleg', beleg);
			} catch (err) {
				await stufe(env, { run }, old)('Felder', 'fehler', 'Beleg konnte nicht geändert werden', start);
				throw err;
			}
			const geaendert = KORREKTUR_BELEGFELDER.filter(feld => old[feld] !== beleg[feld]);
			if (geaendert.length && (await db.all<Belegpreis>('belegpreis')).some(f => f.beleg === old.id && f.herkunft === 'ki')) {
				await protokolliereKorrekturen(env, geaendert.map(feld => korrektur(old, null, 'beleg', feld, old[feld], beleg[feld])));
			}
			await stufe(env, { run }, beleg)('Felder', 'ok', 'Beleg geändert', start);
			const verworfen = beleg.status === 'verworfen';
			if (verworfen || beleg.summe !== old.summe || beleg.waehrung !== old.waehrung) {
				const pruefung = Date.now();
				await aktualisiereBeleg(db, env, beleg, false);
				const message = verworfen ? 'Teilbeträge geprüft und Freigaben zurückgenommen' : 'Teilbeträge geprüft';
				await stufe(env, { run }, beleg)('Plausibilität', 'ok', message, pruefung);
			}
			return { beleg, run };
		}
	},

	receipt_resolve: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			if (p.ohnePreise !== undefined && typeof p.ohnePreise !== 'boolean') throw new Fail('ohnePreise muss ein Schalter sein.');
			const db = await open(env), beleg = await belegOf(db, p.beleg);
			if (beleg.status === 'verworfen') throw new Fail('Der Beleg ist verworfen.');
			const preise = (await db.all<Belegpreis>('belegpreis')).filter(f => f.beleg === beleg.id);
			if (!preise.length && p.ohnePreise !== true) throw new Fail('Der Beleg hat keine Preise. Bitte ausdrücklich ohne Preise erledigen.');
			const now = env.now();
			const fertig = belegMitStatus({
				...beleg, anmerkung: p.anmerkung === undefined ? beleg.anmerkung : p.anmerkung as string
			}, 'fertig', now);
			const belegFehler = validate('beleg', fertig);
			if (belegFehler) throw new Fail(belegFehler);
			const geprueft = preise.map((fare, i) => {
				if (fare.zaehlt !== false && !belegpreisVollstaendig(fare)) {
					const fehlt = [
						!fare.school && 'Schule', !fare.ziel && 'Zielort', fare.betragEur == null && 'Euro-Betrag',
						fare.proPersonEur == null && 'Preis je Person', fare.km == null && 'Luftlinie'
					].filter(Boolean);
					throw new Fail(`Preis ${i + 1} (${fare.id}): Es fehlt: ${fehlt.join(', ')}.`);
				}
				const preis = { ...fare, geprueft: true, at: now.toISOString() };
				const fehler = validate('belegpreis', preis);
				if (fehler) throw new Fail(`Preis ${i + 1} (${fare.id}): ${fehler}`);
				return preis;
			});
			// Erst alle Pflichtangaben prüfen, dann schreiben.
			for (const preis of geprueft) await db.save('belegpreis', preis);
			await db.save('beleg', fertig);
			await stufe(env, { run: await startRun(env) }, fertig)('Erledigen', 'ok', `${geprueft.length} Preise übernommen`, Date.now());
			return { beleg: fertig, accepted: geprueft.length };
		}
	},

	receipt_file_delete: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), beleg = await belegOf(db, p.beleg);
			if (!beleg.datei) return { beleg };
			const start = Date.now();
			await env.files.remove([beleg.sha256]);
			const ohneDatei = { ...beleg, datei: null };
			await db.save('beleg', ohneDatei);
			await stufe(env, { run: await startRun(env) }, beleg)('Datei löschen', 'ok', 'Originaldatei gelöscht', start);
			return { beleg: ohneDatei };
		}
	},

	receipt_delete: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), beleg = await belegOf(db, p.beleg), run = await startRun(env, p.run);
			const start = Date.now();
			if (beleg.datei) await env.files.remove([beleg.sha256]);
			for (const fare of await db.all<Belegpreis>('belegpreis')) {
				if (fare.beleg === beleg.id) await db.drop('belegpreis', fare.id);
			}
			await db.drop('beleg', beleg.id);
			await stufe(env, { run }, beleg)('Zuordnung', 'ok', 'Beleg, Datei und zugehörige Preise gelöscht', start);
			return { beleg: beleg.id, deleted: true, run };
		}
	},

	fare_put: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env);
			const input = p.fare as Partial<Belegpreis> | undefined;
			const old = input?.id === undefined ? undefined : await db.get<Belegpreis>('belegpreis', input.id, 'Belegpreis');
			const beleg = await belegOf(db, input?.beleg ?? old?.beleg);
			const run = await startRun(env, p.run);
			const fare = await speichereBelegpreis(db, env, beleg, p, { run });
			const eintraege = old && input ? korrekturenAmPreis(beleg, old, fare, input) : [];
			if (!old && fare.herkunft === 'hand') {
				const ki = (await db.all<Belegpreis>('belegpreis')).some(f => f.beleg === beleg.id && f.herkunft === 'ki');
				if (ki) eintraege.push(korrektur(beleg, fare, 'neu', null, null, korrekturPreiswerte(fare)));
			}
			if (!old && fare.herkunft === 'ki' && !fare.school) {
				const z = zuordnungVon(p);
				if (z) {
					const merkmale = Object.fromEntries((['schule', 'ort', 'land'] as const)
						.flatMap(feld => z[feld] === undefined ? [] : [[feld, z[feld]]]));
					eintraege.push(korrektur(beleg, fare, 'zuordnung', 'school', merkmale, null));
				}
			}
			await protokolliereKorrekturen(env, eintraege);
			await fuelleGeschwisterpreise(db, env, beleg, fare, { run });
			await aktualisiereBeleg(db, env, beleg);
			return { fare, run };
		}
	},

	fare_delete: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), fare = await db.get<Belegpreis>('belegpreis', p.fare, 'Belegpreis');
			const beleg = await belegOf(db, fare.beleg), run = await startRun(env, p.run), start = Date.now();
			await db.drop('belegpreis', fare.id);
			if (fare.herkunft !== 'hand') {
				const vorher = { ...korrekturPreiswerte(fare), geprueft: fare.geprueft };
				await protokolliereKorrekturen(env, [korrektur(beleg, fare, 'geloescht', null, vorher, null)]);
			}
			await aktualisiereBeleg(db, env, beleg);
			await stufe(env, { run, event: fare.event ?? undefined }, beleg)('Zuordnung', 'ok', 'Belegpreis gelöscht', start);
			return { fare: fare.id, deleted: true, run };
		}
	},

	receipt_import: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const db = await open(env), beleg = await belegOf(db, p.beleg), run = await startRun(env, p.run);
			return await importiereBelege(db, env, beleg, p, { run });
		}
	},

	receipt_template: {
		min: 'viewer', writes: false,
		run: async () => ({
			csv: BELEG_SPALTEN.join(';') + '\n'
				+ 'Beispielschule;Startort;DE;Zielort;hin;bahn;Startort;Zielort;84,50;EUR;3;1;Sparpreis;nein;2026-11-20;2026-12-08;;1\n'
		})
	},

	receipts: {
		min: 'viewer', writes: false,
		run: async (env) => {
			const db = await open(env), belege = await db.all<Beleg>('beleg');
			const preise = (await db.all<Belegpreis>('belegpreis')).map(mitAktuellemZielhinweis);
			const konfidenz = (f: Belegpreis) => Math.min(1, ...Object.values(f.felder).map((v) => v.konfidenz));
			const pruefliste = preise.filter((f) => !f.geprueft).sort((a, b) =>
				Number(b.hinweise.length > 0) - Number(a.hinweise.length > 0) || konfidenz(a) - konfidenz(b));
			return {
				belege: belege.map(beleg => {
					const eigene = preise.filter(f => f.beleg === beleg.id);
					const zustand = beleg.status === 'verworfen' ? 'verworfen' : beleg.status === 'fertig' ? 'erledigt'
						: eigene.length ? 'pruefen' : beleg.lesefehler ? 'fehler' : 'ungelesen';
					const offen = eigene.reduce((n, f) => n + (f.geprueft ? 0 : f.hinweise.length), 0);
					const aufbewahrenBis = zustand === 'erledigt' && beleg.datei && beleg.erledigtAm
						? addDays(beleg.erledigtAm.slice(0, 10), EINST.beleg_datei_tage) : null;
					return { ...beleg, zustand, offen, aufbewahrenBis };
				}),
				preise, pruefliste: pruefliste.map((f) => f.id), limits: { bytes: BELEG_DATEIBYTES }
			};
		}
	},

	fares_accept: {
		min: 'editor', writes: true,
		run: async (env, p) => {
			const ids = p.fares;
			if (ids !== undefined && (!Array.isArray(ids) || ids.length > PREIS_LIMIT
				|| !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(id)))) {
				throw new Fail('Ungültige Liste von Belegpreisen.');
			}
			const db = await open(env), run = await startRun(env, p.run);
			const preise = (await db.all<Belegpreis>('belegpreis')).map(mitAktuellemZielhinweis);
			const preisMap = new Map(preise.map(f => [f.id, f]));
			const belegMap = new Map((await db.all<Beleg>('beleg')).map(b => [b.id, b]));
			const skipped: { id: string; grund: string }[] = [];
			const jeBeleg = new Map<Beleg, number>();
			let accepted = 0;
			for (const id of new Set<string>(ids ?? preise.filter(f => !f.geprueft).map(f => f.id))) {
				const fare = preisMap.get(id), beleg = fare && belegMap.get(fare.beleg);
				if (!fare || !beleg) {
					skipped.push({ id, grund: 'Belegpreis nicht gefunden' });
					continue;
				}
				if (!jeBeleg.has(beleg)) jeBeleg.set(beleg, 0);
				const grund = fare.geprueft ? 'Bereits geprüft' : beleg.status === 'verworfen' ? 'Beleg verworfen'
					: fare.zaehlt !== false && !belegpreisVollstaendig(fare) ? 'Pflichtangaben fehlen' : fare.hinweise.length ? 'Hinweise offen' : null;
				if (grund) {
					skipped.push({ id, grund });
					continue;
				}
				await db.save('belegpreis', { ...fare, geprueft: true, at: env.now().toISOString() });
				jeBeleg.set(beleg, jeBeleg.get(beleg)! + 1);
				accepted++;
			}
			for (const [beleg, count] of jeBeleg) {
				const start = Date.now();
				if (count) await aktualisiereBeleg(db, env, beleg);
				await stufe(env, { run }, beleg)('Sammelübernahme', count ? 'ok' : 'leer', `${count} Preise übernommen`, start);
			}
			return { accepted, skipped };
		}
	},

	receipt_corrections: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			const limit = positiveId(p.limit === undefined ? 200 : p.limit, 'limit', 1, 1000);
			const eintraege = await env.store.corrections?.(limit) ?? [];
			const felder = new Map<string, number>();
			const jeArt: Partial<Record<Korrektur['art'], number>> = {};
			for (const { art, feld } of eintraege) {
				jeArt[art] = (jeArt[art] ?? 0) + 1;
				if (feld && (art === 'feld' || art === 'beleg')) felder.set(feld, (felder.get(feld) ?? 0) + 1);
			}
			const jeFeld = [...felder].map(([feld, anzahl]) => ({ feld, anzahl }))
				.sort((a, b) => b.anzahl - a.anzahl || a.feld.localeCompare(b.feld, 'de'));
			return { eintraege, anzahl: eintraege.length, jeFeld, jeArt };
		}
	},

	receipt_stats: {
		min: 'viewer', writes: false,
		run: async (env, p) => {
			if (p.vorlaeufig !== undefined && typeof p.vorlaeufig !== 'boolean') throw new Fail('vorlaeufig muss ein Schalter sein.');
			const vorlaeufig = p.vorlaeufig === true, db = await open(env);
			const preise = await db.all<Belegpreis>('belegpreis');
			const verworfen = new Set((await db.all<Beleg>('beleg')).filter(b => b.status === 'verworfen').map(b => b.id));
			const aktiv = preise.filter(f => !verworfen.has(f.beleg));
			const schools = await db.all<School>('school');
			return { ...belegAuswertung(aktiv, schools, vorlaeufig), ...belegPunkte(aktiv, schools, { vorlaeufig }), anzahl: preise.length,
				geprueft: aktiv.filter(f => f.geprueft && f.zaehlt !== false).length,
				ausgenommen: aktiv.filter(f => f.geprueft && f.zaehlt === false).length, vorlaeufig, stand: env.now().toISOString() };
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
			const src = S(p.source ?? p.provider ?? 'formel', 'source', 40);
			if (!Object.hasOwn(Q, src)) throw new Fail('Werkzeug unbekannt.');
			if (isFlugWerkzeug(src) && o.mode !== 'flug') throw new Fail(`${Q[src].name} liefert nur Flugpreise.`);
			if (src === 'regiojet' && o.mode === 'flug') throw new Fail('RegioJet liefert nur Bahn- und Fernbuspreise.');
			if (src !== 'formel' && src !== 'tarifregel' && src !== 'belege_historie' && !o.selected && o.violations?.length) {
				throw new Fail(`Diese Verbindung ist nicht machbar (${o.violations.join('; ')}); dafür wird kein Preis abgefragt.`);
			}
			if (src === 'manuell') throw new Fail('Handpreise trägt set_manual_price ein.');
			const run = await startRun(env, p.run);
			const g = await db.get<Group>('group', o.group, 'Gruppe'), s = await db.get<School>('school', o.school, 'Schule'), e = await eventOf(db, { event: o.event });
			if (isFlugWerkzeug(src) || src === 'regiojet') {
				const lauf = { run, event: e.id, group: g.id };
				const { result, price } = src === 'regiojet' ? await regiojetAbfrage(db, env, o, g, s, e, lauf)
					: await flugAbfrage(db, env, o, g, src, lauf);
				return { run, option: o.id, price, prices: o.prices, effective: bestPrice(o), result };
			}
			if (src === 'tarifregel' || src === 'belege_historie') {
				const lauf = { run, event: e.id, group: g.id };
				const { result, price } = src === 'tarifregel' ? await refreshTariff(db, env, o, g, s, e, lauf)
					: await historyForMode(db, env, g, s, e, o.dir, o.mode, lauf, o);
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

	analysis: {
		min: 'viewer', writes: false,
		run: async (env) => {
			const db = await open(env);
			return {
				prognose: prognose(await db.all<Event>('event'), await db.all<School>('school'), await db.all<Group>('group'), await db.all<Option>('option')),
				budgetVerlauf: budgetVerlauf(), stand: env.now().toISOString(),
				quelle: 'Vergleich der Projektwochen (empfohlene Reise je Schule) · Erasmus+ Programme Guides'
			};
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
					lastError: state?.lastError ?? null, lastAt: state?.lastAt ?? null, attribution: c.nachweis ?? null,
					usageNote: c.nutzung_hinweis ?? null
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
			const strassenLauf = only === 'pkw_modell' || only === 'reisebus_modell' || only === 'ors_strasse';
			const flugLauf = isFlugWerkzeug(only);
			const preisLauf = flugLauf || only === 'regiojet';
			if (preisLauf && p.group === undefined) throw new Fail('Preiswerkzeuge laufen nur für eine einzelne Schule.');
			if (only !== undefined && !strassenLauf && !preisLauf
				&& only !== 'transitous' && only !== 'formel' && only !== 'tarifregel' && only !== 'belege_historie') {
				throw new Fail('Werkzeug kann nicht im Gesamtlauf ausgeführt werden.');
			}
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
				if (strassenLauf) {
					steps.push(...await roadFor(db, env, g, s, e, lauf, only as string));
				} else if (preisLauf) {
					const options = (await db.all<Option>('option')).filter(o =>
						o.group === g.id && !o.stale && !o.violations?.length
						&& (flugLauf ? o.mode === 'flug' : o.mode !== 'flug' && !o.estimated));
					for (const o of options) {
						const { result, price, state } = only === 'regiojet' ? await regiojetAbfrage(db, env, o, g, s, e, lauf)
							: await flugAbfrage(db, env, o, g, only, lauf);
						const message = price.note ?? result.grund ?? result.kurz;
						steps.push({ step: `${o.dir}.${o.mode}`, provider: only, state, ok: state === 'ok', message });
					}
				} else if (only === 'tarifregel') {
					for (const dir of DIRS) steps.push(await tariffsForDirection(db, env, g, s, e, dir, lauf));
				} else if (only === 'belege_historie') {
					for (const dir of DIRS) for (const mode of MODES) {
						steps.push((await historyForMode(db, env, g, s, e, dir, mode, lauf)).step);
					}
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
						steps.push(...await roadFor(db, env, g, s, e, lauf));
					}
					for (const d of DIRS) for (const m of only ? ['bahn', 'fernbus'] as const : MODES) {
						const r = await search(db, env, g, d, m, lauf);
						steps.push({ step: `${d}.${m}`, ok: r.ok, message: r.message, state: r.state, provider: r.provider });
						if (m === 'bahn') steps.push(await tariffsForDirection(db, env, g, s, e, d, lauf));
						if (!only) steps.push((await historyForMode(db, env, g, s, e, d, m, lauf)).step);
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
	set_provider_key: {
		min: 'owner', writes: true,
		run: async (env, p) => {
			const id = S(p.provider, 'provider', 40);
			if (!Object.hasOwn(Q, id)) throw new Fail('Werkzeug unbekannt.');
			const c = Q[id];
			if (!c.schluessel) throw new Fail(`${c.name} braucht keinen Schlüssel.`);
			if (!env.store.keySet || !env.store.keyDelete) throw new Fail('Der Tresor ist nicht eingerichtet.', 500);
			if (p.value === null) {
				await env.store.keyDelete(tresorName(c));
				return { provider: id, set: false };
			}
			// Der Wert steht nie in einer Fehlermeldung, einem Protokoll oder einer Antwort.
			const value = typeof p.value === 'string' ? p.value.trim() : '';
			if (value.length < 8 || value.length > 500 || /[\s\p{Cc}]/u.test(value)) {
				throw new Fail('Der Schlüssel braucht 8 bis 500 Zeichen ohne Leerzeichen.');
			}
			await env.store.keySet(tresorName(c), value);
			return { provider: id, set: true };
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
