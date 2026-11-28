/**
 * Datenquellen. Jede Quelle ist ein Modul mit gleicher Schnittstelle, eigenem Ausschalter
 * (config/quellen.json und Schalter in der Datenbank) und eigenem Abfragelimit.
 *
 * Regeln für alle Module:
 *  - Jede Antwort landet mit Zeitstempel im Zwischenspeicher, jede Abfrage im Protokoll.
 *  - Kein Umgehen von Bot-Schutz: Antwortet eine Quelle mit 403/429 oder einer Sperrseite,
 *    schaltet sich das Modul ab und meldet das. Wieder einschalten geht nur von Hand.
 *  - Ohne Netz (oder Quelle aus) gilt der Zwischenspeicher, auch wenn er abgelaufen ist;
 *    das wird am Ergebnis vermerkt.
 *
 * Stufe 2 und 3 fügen hier nur neue Einträge in MODULE hinzu.
 */
import type { Env, Leg, Option, Price } from './modell.ts';
import { EINST, estimate, hash, QUELLEN, REGELN, type Mode } from './rechnen.ts';

type QCfg = { name: string; stufe: number; an: boolean; inoffiziell: boolean; modul: boolean; liefert: string; basis?: string; abstand_ms?: number; tageslimit?: number; nachweis?: string; buchungsfenster_tage?: number };
export const Q = QUELLEN.quellen as Record<string, QCfg>;

export class SourceError extends Error {}
export interface Answer<T> { data: T; at: string; cached: boolean; stale: boolean; note: string | null }

/** Warum eine Quelle gerade nicht im Netz fragen darf (null = darf). */
export async function offReason(env: Env, id: string): Promise<string | null> {
	const c = Q[id];
	if (!c) return `Quelle „${id}“ ist unbekannt.`;
	if (!c.modul) return `${c.name}: Modul ist in Stufe 1 nicht vorhanden (Stufe ${c.stufe}${c.inoffiziell ? ', inoffiziell' : ''}).`;
	const s = (await env.store.states())[id];
	if (s?.blockedAt) return `${c.name} hat blockiert (${s.reason ?? 'ohne Angabe'}); das Modul ist abgeschaltet.`;
	if (!(s ? s.enabled : c.an)) return `${c.name} ist ausgeschaltet.`;
	if (env.offline) return 'Lauf ohne Netz.';
	if (c.basis && !env.contact) return `${c.name}: Kontaktadresse für den User-Agent fehlt (REISE_CONTACT).`;
	return null;
}

/** Eine Abfrage bei einer Netz-Quelle: Zwischenspeicher, Limit, User-Agent, Sperr-Erkennung, Protokoll. */
export async function ask<T>(env: Env, id: string, job: string, url: string, ttlMs: number, reduce: (raw: unknown) => T): Promise<Answer<T>> {
	const c = Q[id], key = hash(url), t0 = env.now().getTime();
	const log = (ok: boolean, message: string, status: number | null = null, cached = false) =>
		env.store.log({ provider: id, job, request: url, status, ms: env.now().getTime() - t0, cached, ok, message: message.slice(0, 300) });
	const hit = await env.store.cacheGet(id, key);
	if (hit && t0 - Date.parse(hit.at) < ttlMs) {
		await log(true, 'aus dem Zwischenspeicher', null, true);
		return { data: hit.response as T, at: hit.at, cached: true, stale: false, note: null };
	}
	const fallback = async (why: string): Promise<Answer<T>> => {
		if (!hit) { await log(false, why); throw new SourceError(why); }
		await log(true, `${why} Abgelaufener Zwischenspeicher verwendet.`, null, true);
		return { data: hit.response as T, at: hit.at, cached: true, stale: true, note: `${why} Stand aus dem Zwischenspeicher.` };
	};
	const off = await offReason(env, id);
	if (off) return fallback(off);
	const slot = await env.store.claim(id, c.abstand_ms ?? 1000, c.tageslimit ?? 100);
	if (!slot.ok) return fallback(`${c.name}: Tageslimit von ${c.tageslimit} Abfragen erreicht.`);
	if (slot.waitMs > 0) await env.sleep(slot.waitMs);

	let r: Response;
	try {
		r = await env.fetch(url, {
			headers: { 'User-Agent': `${QUELLEN.projekt.name}/${QUELLEN.projekt.version} (${env.contact})`, Accept: 'application/json' },
			signal: AbortSignal.timeout(30000)
		});
	} catch (e) {
		return fallback(`${c.name} nicht erreichbar (${(e as Error).name === 'TimeoutError' ? 'Zeitüberschreitung' : 'kein Netz'}).`);
	}
	const type = r.headers.get('content-type') ?? '';
	if (r.status === 403 || r.status === 429 || r.status === 451 || (r.ok && !type.includes('json'))) {
		const reason = r.ok ? 'Sperrseite statt Daten' : `HTTP ${r.status}`;
		await env.store.block(id, reason);
		await r.body?.cancel();
		return fallback(`${c.name} hat die Abfrage abgewiesen (${reason}). Das Modul ist jetzt abgeschaltet.`);
	}
	if (!r.ok) { await r.body?.cancel(); return fallback(`${c.name} meldet einen Fehler (HTTP ${r.status}).`); }
	let data: T;
	try { data = reduce(await r.json()); } catch { return fallback(`${c.name}: Antwort nicht lesbar.`); }
	await env.store.cachePut(id, key, url, data);
	await log(true, 'abgefragt', r.status);
	return { data, at: env.now().toISOString(), cached: false, stale: false, note: null };
}

// =====================================================================
// Transitous (MOTIS 2): Verbindungen und Ortssuche
// =====================================================================
/** Verkehrsmittel für die Suche. Bahn: Züge plus Nahverkehr; Fernbus: Fernbus plus Nahverkehr und Regionalzüge als Zubringer. */
const TRANSIT: Record<'bahn' | 'fernbus', string> = {
	bahn: 'RAIL,SUBWAY,TRAM,BUS,FERRY',
	fernbus: 'COACH,BUS,TRAM,SUBWAY,SUBURBAN,REGIONAL_RAIL,REGIONAL_FAST_RAIL,FERRY'
};
const LEG_KIND: Record<string, Leg['kind']> = {
	HIGHSPEED_RAIL: 'bahn', LONG_DISTANCE: 'bahn', NIGHT_RAIL: 'bahn', REGIONAL_RAIL: 'bahn', REGIONAL_FAST_RAIL: 'bahn', RAIL: 'bahn', SUBURBAN: 'bahn',
	COACH: 'fernbus', AIRPLANE: 'flug'
};
export interface Itinerary { dep: string; arr: string; minutes: number; transfers: number; legs: Leg[] }
export interface PlanReq { from: string; to: string; time: string; arriveBy: boolean; mode: 'bahn' | 'fernbus' }

export function planUrl(q: PlanReq): string {
	const p = new URLSearchParams({
		fromPlace: q.from, toPlace: q.to, time: q.time, arriveBy: String(q.arriveBy), transitModes: TRANSIT[q.mode],
		searchWindow: String(EINST.suchfenster_stunden * 3600), minTransferTime: String(EINST.umstieg_min_min),
		detailedLegs: 'false', withFares: 'false', language: 'de'
	});
	return `${Q.transitous.basis}/api/v6/plan?${p}`;
}
/** Aus der Antwort bleibt, was das Toolkit braucht (keine Geometrien, keine Zwischenhalte). */
export function reducePlan(raw: unknown): Itinerary[] {
	const its = (raw as { itineraries?: unknown[] })?.itineraries;
	if (!Array.isArray(its)) throw new Error('itineraries fehlt');
	// deno-lint-ignore no-explicit-any
	return its.map((it: any) => ({
		dep: it.startTime, arr: it.endTime, minutes: Math.round(it.duration / 60), transfers: it.transfers ?? 0,
		// deno-lint-ignore no-explicit-any
		legs: (it.legs as any[]).filter((l) => l.mode !== 'WALK').map((l): Leg => ({
			kind: LEG_KIND[l.mode] ?? 'nahverkehr', line: String(l.displayName || l.routeShortName || l.mode).slice(0, 60), agency: String(l.agencyName ?? '').slice(0, 80),
			from: String(l.from?.name ?? '').slice(0, 120), to: String(l.to?.name ?? '').slice(0, 120), dep: l.startTime, arr: l.endTime,
			fromTz: l.from?.tz, toTz: l.to?.tz, fromStop: l.from?.stopId, toStop: l.to?.stopId
		}))
	}));
}

export interface Place { type: string; name: string; id: string; lat: number; lon: number; country: string; area: string; modes: string[] }
export function geocodeUrl(text: string, type: 'STOP' | 'PLACE,ADDRESS'): string {
	return `${Q.transitous.basis}/api/v1/geocode?${new URLSearchParams({ text, type, language: 'de' })}`;
}
export function reduceGeocode(raw: unknown): Place[] {
	if (!Array.isArray(raw)) throw new Error('Liste erwartet');
	// deno-lint-ignore no-explicit-any
	return raw.slice(0, 20).map((m: any) => ({
		type: String(m.type), name: String(m.name ?? '').slice(0, 200), id: String(m.id ?? '').slice(0, 300), lat: +m.lat, lon: +m.lon, country: String(m.country ?? '').toUpperCase(),
		// deno-lint-ignore no-explicit-any
		area: ((m.areas ?? []) as any[]).filter((a) => a.default || a.matched).map((a) => a.name).slice(0, 3).join(', '),
		modes: Array.isArray(m.modes) ? m.modes : []
	})).filter((p) => isFinite(p.lat) && isFinite(p.lon));
}
export const isRailStop = (p: Place) => p.modes.some((m) => LEG_KIND[m] === 'bahn');

// =====================================================================
// Buchungslinks: Sprung in die Suche, aus den Daten der Option zusammengesetzt
// =====================================================================
function local(isoTime: string | null, tz: string | undefined, date: string) {
	if (!isoTime) return { date, time: '08:00' };
	const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz || EINST.zeitzone_ziel, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(isoTime)).map((x) => [x.type, x.value]));
	return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
export interface End { name: string; lat: number; lon: number }
/**
 * Der Link zeigt auf den gewünschten Reisetag (nicht auf den Ersatztag), mit der Uhrzeit der Option.
 * `ends` = Start und Ziel mit Koordinaten; `airports` = Kürzel für Flüge.
 *
 * Geprüft am 27.11.2026:
 *  - bahn.de belegt die Suche nur vor, wenn Start und Ziel als Ort mit Koordinaten mitkommen (soid/zoid);
 *    Namen allein ergeben „Keine Verbindungen gefunden“. Online höchstens 5 Reisende, darüber die Gruppensuche (F15).
 *  - Flix übernimmt aus dem Link Datum und Personenzahl, Orte nur über eigene Stadt-Kennungen, die das
 *    Toolkit nicht hat. Start und Ziel sind dort von Hand zu wählen.
 */
export function bookingLinks(o: Pick<Option, 'mode' | 'dir' | 'legs' | 'dep' | 'requestedDate' | 'date'>, party: { students: number; adults: number }, ends: { from: End; to: End } | null, airports: { from: string; to: string } | null): { label: string; url: string }[] {
	const persons = party.students + party.adults;
	const first = o.legs[0], t = local(o.dep, first?.fromTz, o.date);
	const day = o.requestedDate, [y, m, d] = day.split('-');
	if (o.mode === 'bahn' && ends) {
		// Reisende in der Schreibweise von bahn.de: 13 = Erwachsene (27–64), 9 = Jugendliche (15–26), 16 = keine Ermäßigung
		const r = [party.adults && `13:16:KLASSENLOS:${party.adults}`, party.students && `9:16:KLASSENLOS:${party.students}`].filter(Boolean).join(',');
		const lid = (e: End) => encodeURIComponent(`A=2@O=${e.name}@X=${Math.round(e.lon * 1e6)}@Y=${Math.round(e.lat * 1e6)}@`);
		return [{ label: 'bahn.de', url: `https://www.bahn.de/buchung/fahrplan/suche#sts=true&so=${encodeURIComponent(ends.from.name)}&zo=${encodeURIComponent(ends.to.name)}&soid=${lid(ends.from)}&zoid=${lid(ends.to)}&kl=2&r=${r}&hd=${day}T${t.time}:00&hza=D&ar=false&s=true&d=false&hz=%5B%5D&fm=false&bp=false` }];
	}
	if (o.mode === 'fernbus') return [{ label: 'Flix (Orte dort wählen)', url: `https://shop.flixbus.de/search?${new URLSearchParams({ rideDate: `${d}.${m}.${y}`, adult: String(persons), _locale: 'de' })}` }];
	if (!airports) return [];
	const q = `Flüge von ${airports.from} nach ${airports.to} am ${day} für ${persons} Erwachsene, nur Hinflug`;
	return [{ label: 'Google Flights', url: `https://www.google.com/travel/flights?${new URLSearchParams({ q, hl: 'de', curr: 'EUR' })}` }];
}

// =====================================================================
// Preise
// =====================================================================
/** F12: Schätzung, immer vorhanden. */
export function estimatePrice(mode: Mode, km: number, country: string, persons: number, at: string, link?: string): Price {
	const e = estimate(mode, km, country, persons);
	return { total: e.total, perPerson: e.perPerson, currency: 'EUR', source: REGELN.quelle, at, status: 'schaetzung', ...(link ? { link } : {}) };
}

/**
 * Preis einer Option bei einer Quelle (Werkzeug fetch_prices). In Stufe 1 liefert nur die eigene
 * Berechnung Beträge; jede andere Quelle ergibt einen Eintrag ohne Betrag mit lesbarem Grund.
 */
export async function sourcePrice(env: Env, id: string, o: Option, today: string): Promise<Price> {
	const c = Q[id], at = env.now().toISOString(), link = o.links[0]?.url;
	const none = (status: 'nicht_veroeffentlicht' | 'nicht_verfuegbar', note: string): Price =>
		({ total: null, perPerson: null, currency: 'EUR', source: c?.name ?? id, at, status, note, ...(link ? { link } : {}) });
	const off = await offReason(env, id);
	if (off) return none('nicht_verfuegbar', off);
	const days = Math.round((Date.parse(o.requestedDate) - Date.parse(today)) / 86400000);
	if (c.buchungsfenster_tage && days > c.buchungsfenster_tage) return none('nicht_veroeffentlicht', `Reisetag liegt ${days} Tage voraus, ${c.name} verkauft etwa ${c.buchungsfenster_tage} Tage im Voraus.`);
	return none('nicht_verfuegbar', `${c.name} liefert keine Preise.`);
}
