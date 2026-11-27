/**
 * Eigene Berechnung: Luftlinie, Erasmus-Budget, Preisschätzung, Datum und Zeit.
 * Reine Funktionen ohne Netz und ohne Datenbank; die Regeln stehen in config/*.json.
 */
import ERASMUS_2027 from './config/erasmus_2027.json' with { type: 'json' };
import REGELN from './config/preisregeln.json' with { type: 'json' };
import QUELLEN from './config/quellen.json' with { type: 'json' };
import FLUGHAEFEN from './config/flughaefen.json' with { type: 'json' };

export { QUELLEN, REGELN };
export const EINST = QUELLEN.einstellungen;

/** Pauschalen je Programmjahr. Neues Jahr = neue Datei config/erasmus_<jahr>.json und eine Zeile hier. */
export const ERASMUS: Record<string, typeof ERASMUS_2027> = { '2027': ERASMUS_2027 };

export const STATUS = ['schaetzung', 'abgefragt', 'hochgerechnet', 'ki', 'manuell', 'nicht_veroeffentlicht', 'nicht_verfuegbar'] as const;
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
export function nearestAirports(p: Pos, n = 3): Airport[] {
	return AIRPORTS.map((a) => ({ ...a, km: Math.round(haversine(p, a)) }))
		.sort((a, b) => a.km + (a.large ? 0 : 60) - (b.km + (b.large ? 0 : 60)) || a.iata.localeCompare(b.iata)).slice(0, n);
}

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
/**
 * F8 Ersatztag: Liegt der Reisetag weiter weg als der Fahrplan reicht, wird mit dem
 * gleichen Wochentag in der Woche ab `heute + Vorlauf` gerechnet. Ein früher gewählter
 * Ersatztag bleibt, solange er nicht in der Vergangenheit liegt (Wiederholbarkeit).
 */
export function travelDate(requested: string, today: string, previous?: string | null): { date: string; substitute: boolean } {
	const days = (a: string, b: string) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
	if (days(requested, today) <= EINST.fahrplan_horizont_tage && days(requested, today) >= 0) return { date: requested, substitute: false };
	const wd = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay();
	if (previous && isDate(previous) && days(previous, today) >= 0 && wd(previous) === wd(requested)) return { date: previous, substitute: true };
	let d = addDays(today, EINST.ersatztag_vorlauf_tage);
	while (wd(d) !== wd(requested)) d = addDays(d, 1);
	return { date: d, substitute: true };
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
