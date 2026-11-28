/**
 * Eigene Berechnung: Luftlinie, Erasmus-Budget, Preisschätzung, Datum und Zeit.
 * Reine Funktionen ohne Netz und ohne Datenbank; die Regeln stehen in config/*.json.
 */
import ERASMUS_2027 from './config/erasmus_2027.json' with { type: 'json' };
import ERASMUS_VERLAUF from './config/erasmus_verlauf.json' with { type: 'json' };
import REGELN from './config/preisregeln.json' with { type: 'json' };
import QUELLEN from './config/quellen.json' with { type: 'json' };
import FLUGHAEFEN from './config/flughaefen.json' with { type: 'json' };

export { QUELLEN, REGELN };
export const EINST = QUELLEN.einstellungen;

/** Pauschalen je Programmjahr. Neues Jahr = neue Datei config/erasmus_<jahr>.json und eine Zeile hier. */
export const ERASMUS: Record<string, typeof ERASMUS_2027> = { '2027': ERASMUS_2027 };

export const PRICE_PRIORITY = ['manuell', 'abgefragt', 'hochgerechnet', 'beleg', 'tarif', 'ki', 'schaetzung'] as const;
export const STATUS = [...PRICE_PRIORITY, 'nicht_veroeffentlicht', 'nicht_verfuegbar'] as const;
export type Status = (typeof STATUS)[number];
export type Mode = 'bahn' | 'fernbus' | 'flug';
export const MODES: Mode[] = ['bahn', 'fernbus', 'flug'];
export type Dir = 'hin' | 'rueck';
export const DIRS: Dir[] = ['hin', 'rueck'];
export interface Pos { lat: number; lon: number }

// ---------- F2 Luftlinie ----------
export function haversine(a: Pos, b: Pos): number {
	const R = 6371.0088, rad = (x: number) => (x * Math.PI) / 180;
	const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------- F3–F5 Budget ----------
export interface Budget {
	km: number; programYear: number; persons: number;
	band: { fromKm: number; toKm: number | null } | null;
	green: number; nonGreen: number; perPerson: { green: number; nonGreen: number };
	warning: string | null; source: string; at: string;
}

/** Band nach ganzen Kilometern (99,9 km liegt im Band 10–99). */
export function bandFor(km: number, year: number | string) {
	const cfg = ERASMUS[String(year)];
	if (!cfg) throw new Error(`Für das Programmjahr ${year} gibt es keine Pauschalen-Datei.`);
	const k = Math.floor(km);
	const band = cfg.baender.find((b) => k >= b.ab_km && (b.bis_km == null || k <= b.bis_km)) ?? null;
	// F5: weniger als grenzwarnung_km von einer Bandgrenze entfernt
	const near = cfg.baender.map((b) => b.ab_km).filter((g) => Math.abs(km - g) < cfg.grenzwarnung_km);
	let warning: string | null = null;
	if (!band) warning = `Unter ${cfg.baender[0].ab_km} km gibt es keine Reisepauschale.`;
	if (near.length) warning = `${warning ? warning + ' ' : ''}Luftlinie ${fmtKm(km)} km liegt nur ${fmtKm(Math.abs(km - near[0]))} km von der Bandgrenze ${near[0]} km entfernt – bitte mit dem Entfernungsrechner der EU gegenprüfen.`;
	return { band, warning, cfg };
}

export function budget(km: number, persons: number, year: number | string, at: string): Budget {
	const { band, warning, cfg } = bandFor(km, year);
	const g = band?.gruen ?? 0, n = band?.nicht_gruen ?? 0;
	return {
		km: Math.round(km * 10) / 10, programYear: cfg.programmjahr, persons,
		band: band ? { fromKm: band.ab_km, toKm: band.bis_km } : null,
		green: g * persons, nonGreen: n * persons, perPerson: { green: g, nonGreen: n },
		warning, source: cfg.quelle, at
	};
}

export function flightRestriction(year: number, school: { lat: number | null; lon: number | null }, target: Pos): string | null {
	const kmMin = ERASMUS[year]?.flug_ab_km;
	if (kmMin == null || school.lat == null || school.lon == null || target.lat == null || target.lon == null) return null;
	return haversine({ lat: school.lat, lon: school.lon }, target) < kmMin ? `Flug entfällt: unter ${kmMin} km Luftlinie` : null;
}

/** Pauschalen aller belegten Programmjahre für die Analyse; gerechnet wird weiter nur mit ERASMUS. */
export function budgetVerlauf() {
	type Band = { ab_km: number; bis_km: number | null; gruen: number | null; nicht_gruen: number };
	const stufen = (baender: Band[]) => baender.map((b) => ({ vonKm: b.ab_km, bisKm: b.bis_km, green: b.gruen, nonGreen: b.nicht_gruen }));
	const staende = ERASMUS_VERLAUF.staende as Record<string, Band[]>;
	return [
		...ERASMUS_VERLAUF.jahre.map((j) => ({
			jahr: j.programmjahr, quelle: j.quelle, quelleUrl: j.quelle_url, geprueftAm: ERASMUS_VERLAUF.geprueft_am,
			status: 'amtlich', hinweis: j.hinweis ?? null, stufen: stufen(staende[j.stand])
		})),
		...Object.values(ERASMUS).map((c) => ({
			jahr: c.programmjahr, quelle: c.quelle, quelleUrl: c.quelle_url, geprueftAm: c.geprueft_am,
			status: 'amtlich', hinweis: null as string | null, stufen: stufen(c.baender)
		}))
	].sort((a, b) => a.jahr - b.jahr);
}

export function isGreen(parts: readonly { dir?: Dir; mode: Mode }[]): boolean {
	return parts.length > 0 && parts.filter((part) => part.mode === 'bahn' || part.mode === 'fernbus').length * 2 >= parts.length;
}

export function greenTravelHint(year: number): string | null {
	const days = ERASMUS[year]?.gruene_zusatzreisetage;
	return days == null ? null : `Bei Green Travel sind bis zu ${days} zusätzliche Reisetage förderfähig (individuelle Unterstützung).`;
}

export function expensiveTravelHint(year: number, budget: number, total: number): string | null {
	const limit = ERASMUS[year]?.expensive_travel_anteil;
	if (limit == null || total <= 0 || budget / total >= limit) return null;
	const percent = Math.floor(budget * 100 / total);
	return `Expensive Travel prüfen: Die Pauschale deckt nur ${percent} % der ermittelten Kosten.`;
}

// ---------- F12 Preisschätzung ----------
/** Preis pro Person und Richtung nach preisregeln.json. */
export function estimate(mode: Mode, km: number, country: string, persons: number) {
	const r = REGELN[mode];
	const dist = km * r.umwegfaktor;
	let sum = r.grundpreis, from = 0;
	for (const s of r.stufen) {
		const to = s.bis_km ?? Infinity;
		if (dist > from) sum += (Math.min(dist, to) - from) * s.eur_je_km;
		from = to;
	}
	const f = mode === 'flug' ? 1 : ((REGELN.laenderfaktor as Record<string, number>)[country] ?? REGELN.laenderfaktor_standard);
	const perPerson = Math.round(Math.max(r.mindestpreis, sum) * f);
	return { perPerson, total: perPerson * persons };
}

/** Flug in Stufe 1: Abschätzung der Reisezeit in Minuten (siehe preisregeln.json → flugdauer). */
export function flightMinutes(kmToAirport: number, kmFlight: number, kmFromAirport: number) {
	const f = REGELN.flugdauer;
	const feeder = (km: number) => Math.round((km / f.zubringer_kmh) * 60);
	const air = Math.round((kmFlight / f.flug_kmh) * 60 + f.flug_zuschlag_min);
	return { before: feeder(kmToAirport) + f.vorlauf_min, air, after: f.nachlauf_min + feeder(kmFromAirport), total: feeder(kmToAirport) + f.vorlauf_min + air + f.nachlauf_min + feeder(kmFromAirport) };
}

// ---------- Flughäfen ----------
export interface Airport { iata: string; name: string; city: string; country: string; lat: number; lon: number; large: boolean; km?: number }
const AIRPORTS: Airport[] = (FLUGHAEFEN.liste as (string | number)[][]).map((a) => ({ iata: a[0] as string, name: a[1] as string, city: a[2] as string, country: a[3] as string, lat: a[4] as number, lon: a[5] as number, large: a[6] === 1 }));
export const airport = (iata: string) => AIRPORTS.find((a) => a.iata === iata) ?? null;
/** Nächste Flughäfen per Luftlinie; kleine zählen wie 60 km weiter weg. */
export function airportsNear(p: Pos, radiusKm: number, n: number): Airport[] {
	return AIRPORTS.map((a) => ({ ...a, km: haversine(p, a) })).filter((a) => a.km <= radiusKm)
		.map((a) => ({ ...a, km: Math.round(a.km) }))
		.sort((a, b) => a.km + (a.large ? 0 : 60) - (b.km + (b.large ? 0 : 60)) || a.iata.localeCompare(b.iata)).slice(0, n);
}
export const nearestAirports = (p: Pos, n = 3) => airportsNear(p, Infinity, n);

// ---------- Datum und Zeit ----------
const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isDate = (s: unknown): s is string => typeof s === 'string' && DATE.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
export const isTime = (s: unknown): s is string => typeof s === 'string' && TIME.test(s);
export function addDays(date: string, n: number): string {
	return new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}
/** Ortszeit (Datum, Uhrzeit, Zeitzone) → UTC. */
export function zonedToUtc(date: string, time: string, tz: string): Date {
	const guess = Date.parse(`${date}T${time}:00Z`);
	const off = (t: number) => {
		const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
		return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
	};
	const t = guess - off(guess);
	return new Date(guess - off(t));
}
export const localDay = (iso: string | Date, tz?: string) =>
	new Intl.DateTimeFormat('sv-SE', { timeZone: tz || EINST.zeitzone_ziel, year: 'numeric', month: '2-digit', day: '2-digit' })
		.format(typeof iso === 'string' ? new Date(iso) : iso);

const weekday = (day: string) => new Date(day + 'T00:00:00Z').getUTCDay();

export function travelDates(requested: string, today: string, previous?: string | null): { date: string; substitute: boolean }[] {
	const sameWeekday = (from: string) => addDays(from, (weekday(requested) - weekday(from) + 7) % 7);
	const saved = previous && isDate(previous) && previous >= today && previous !== requested && weekday(previous) === weekday(requested);
	const dates = [
		...(requested >= today ? [requested] : []),
		saved ? previous : sameWeekday(addDays(today, EINST.ersatztag_vorlauf_tage)),
		sameWeekday(addDays(today, 1))
	];
	return [...new Set(dates)].map((date) => ({ date, substitute: date !== requested }));
}

type TimedLeg = { arr?: string | null; dep?: string | null; from?: string; to?: string; fromTz?: string; toTz?: string };
type TimedTrip = { dep: string | null; arr: string | null; legs: readonly TimedLeg[] };
const localTime = (time: Date, tz: string) =>
	new Intl.DateTimeFormat('de-DE', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(time);

function crossesNight(arr: Date, dep: Date, tz: string): boolean {
	const from = localDay(arr, tz), until = localDay(dep, tz);
	const overnight = EINST.nacht_von >= EINST.nacht_bis;
	for (let day = overnight ? addDays(from, -1) : from; day <= until; day = addDays(day, 1)) {
		const start = zonedToUtc(day, EINST.nacht_von, tz);
		const end = zonedToUtc(overnight ? addDays(day, 1) : day, EINST.nacht_bis, tz);
		if (arr < end && dep > start) return true;
	}
	return false;
}

export function violations(it: TimedTrip, { dir, deadline, tz }: { dir: Dir; deadline: Date; tz: string }): string[] {
	const result: string[] = [];
	if (dir === 'hin' && it.arr && new Date(it.arr) > deadline) {
		result.push(`Ankunft ${localTime(new Date(it.arr), tz)} – nach der spätesten Ankunft ${localTime(deadline, tz)}`);
	} else if (dir === 'rueck' && it.dep && new Date(it.dep) < deadline) {
		result.push(`Abfahrt ${localTime(new Date(it.dep), tz)} – vor der frühesten Abfahrt ${localTime(deadline, tz)}`);
	}
	for (let i = 1; i < it.legs.length; i++) {
		const before = it.legs[i - 1], after = it.legs[i];
		if (!before.arr || !after.dep) continue;
		const arr = new Date(before.arr), dep = new Date(after.dep);
		const minutes = (+dep - +arr) / 60000;
		const place = before.to || after.from || 'unbekanntem Ort';
		if (minutes < EINST.umstieg_min_min) {
			result.push(`Umstieg in ${place} nur ${Math.floor(minutes)} min (mindestens ${EINST.umstieg_min_min})`);
		}
		if (minutes > EINST.nacht_wartezeit_max_min && crossesNight(arr, dep, before.toTz || tz)) {
			const duration = `${Math.floor(minutes / 60)} h ${String(Math.floor(minutes % 60)).padStart(2, '0')}`;
			result.push(`${duration} Wartezeit in ${place} zwischen ${EINST.nacht_von} und ${EINST.nacht_bis}`);
		}
	}
	return result;
}

const shortDay = (day: string) => `${['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'][weekday(day)]} ${day.slice(8)}.${day.slice(5, 7)}.`;
export function comparisonDate(date: string, requested: string): string {
	return `Vergleichsdatum ${shortDay(date)}${date.slice(0, 4)} – für den ${requested.slice(8)}.${requested.slice(5, 7)}.${requested.slice(0, 4)} liegen noch keine Fahrplandaten vor (gleicher Wochentag)`;
}

const daysBetween = (from: string, to: string) =>
	(Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000;

export function dayNote(it: TimedTrip, { dir, day, tz }: { dir: Dir; day: string; tz: string }): string | null {
	if (dir === 'hin') {
		const before = addDays(day, -1);
		if (it.arr && localDay(it.arr, tz) === before) return `Ankunft am Vortag (${shortDay(before)}) – Zusatznacht am Zielort`;
		if (it.dep) {
			const start = localDay(it.dep, it.legs[0]?.fromTz || tz);
			const days = daysBetween(start, day);
			if (days === 1) return `Abfahrt am Vortag (${shortDay(start)}), Fahrt über Nacht`;
			if (days > 1) return `Abfahrt ${days} Tage vorher (${shortDay(start)}), ${days} Nächte unterwegs`;
		}
	} else {
		const after = addDays(day, 1);
		if (it.dep && localDay(it.dep, tz) === after) return `Abfahrt am Folgetag (${shortDay(after)}) – Zusatznacht am Zielort`;
		if (it.arr) {
			const end = localDay(it.arr, it.legs[it.legs.length - 1]?.toTz || tz);
			const days = daysBetween(day, end);
			if (days === 1) return `Ankunft am Folgetag (${shortDay(end)}), Fahrt über Nacht`;
			if (days > 1) return `Ankunft ${days} Tage später (${shortDay(end)}), ${days} Nächte unterwegs`;
		}
	}
	return null;
}

// ---------- Kleinkram ----------
export const fmtKm = (km: number) => (Math.round(km * 10) / 10).toLocaleString('de-DE');
export function slug(s: string, max = 40): string {
	return s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
		.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/đ/g, 'd')
		.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max).replace(/-$/, '') || 'x';
}
/** kurzer, stabiler Hash (FNV-1a, zwei Durchläufe) für Schlüssel */
export function hash(s: string): string {
	const run = (seed: number) => { let h = seed; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, '0'); };
	return run(2166136261) + run(84696351);
}
