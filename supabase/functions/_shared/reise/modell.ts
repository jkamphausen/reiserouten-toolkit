/**
 * Datenmodell und Prüfregeln. Jedes Objekt wird vor dem Speichern hier geprüft –
 * egal ob der Auftrag von der Oberfläche oder vom MCP-Server kommt.
 *
 * Keine personenbezogenen Daten: Es gibt kein Feld für Namen von Personen.
 */
import { DIRS, isDate, isTime, MODES, PRICE_PRIORITY, STATUS, type Budget, type Dir, type Mode, type Status, QUELLEN } from './rechnen.ts';

export type Kind = 'event' | 'school' | 'group' | 'option';
export const KINDS: Kind[] = ['event', 'school', 'group', 'option'];

export interface Station { name: string; id: string; lat: number; lon: number }
export interface Event {
	id: string; name: string; place: string; lat: number; lon: number; station: Station | null; airports: string[];
	arrivalDate: string; departureDate: string; latestArrival: string; earliestDeparture: string;
	programYear: number; flightFromHours: number; tz: string;
}
export interface School {
	id: string; name: string; place: string; country: string; lat: number | null; lon: number | null;
	station: Station | null; airports: string[]; confirmed: boolean;
}
export interface Group {
	id: string; event: string; school: string; students: number; adults: number; ages: string; extraDay: number;
	budget: Budget | null; substitute: Partial<Record<Dir, string>>; notes: Partial<Record<string, string>>;
}
/** Kein Preis ohne Quelle, Abfragezeit und Status. */
export interface Price { total: number | null; perPerson: number | null; currency: 'EUR'; source: string; at: string; status: Status; tool?: string; link?: string; note?: string }
export interface Leg { kind: 'bahn' | 'fernbus' | 'nahverkehr' | 'flug' | 'zubringer'; line: string; agency: string; from: string; to: string; dep: string | null; arr: string | null; fromTz?: string; toTz?: string; fromStop?: string; toStop?: string; product?: string; minutes?: number }
export interface Option {
	id: string; group: string; event: string; school: string; dir: Dir; mode: Mode;
	dep: string | null; arr: string | null; minutes: number; transfers: number; legs: Leg[]; agencies: string[];
	selected: boolean; rank: number;
	violations?: string[]; dayNote?: string | null;
	/** gewünschter Reisetag und der Tag, mit dem gerechnet wurde (F8) */
	requestedDate: string; date: string; substitute: boolean;
	needsExtraDay: boolean;
	/** true = keine echte Verbindung, sondern Abschätzung (Flug in Stufe 1) */
	estimated: boolean;
	/** nicht mehr im letzten Suchergebnis, aber behalten (gewählt oder Handpreis) */
	stale?: boolean;
	source: { name: string; at: string; note?: string };
	prices: Price[]; links: { label: string; url: string }[]; hints: { text: string; url: string }[];
}
export type AnyDoc = Event | School | Group | Option;

const str = (v: unknown, max: number, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max;
const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
const int = (v: unknown, lo: number, hi: number) => num(v, lo, hi) && Number.isInteger(v);
const iso = (v: unknown) => typeof v === 'string' && v.length <= 40 && !isNaN(Date.parse(v));
const url = (v: unknown) => typeof v === 'string' && v.length <= 2000 && /^https:\/\//.test(v);
const station = (s: unknown) => s === null || (!!s && typeof s === 'object' && str((s as Station).name, 200, 1) && str((s as Station).id, 300) && num((s as Station).lat, -90, 90) && num((s as Station).lon, -180, 180));
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;

export function priceError(p: unknown): string | null {
	if (!p || typeof p !== 'object') return 'Preis muss ein Objekt sein';
	const x = p as Price;
	if (!str(x.source, 200, 1)) return 'Preis ohne Quelle';
	if (!iso(x.at)) return 'Preis ohne Abfragezeit';
	if (!STATUS.includes(x.status)) return 'Preis ohne gültigen Status';
	const empty = x.status === 'nicht_veroeffentlicht' || x.status === 'nicht_verfuegbar';
	if (empty ? x.total !== null || x.perPerson !== null : !num(x.total, 0, 1e6) || !num(x.perPerson, 0, 1e6)) return empty ? 'Dieser Status trägt keinen Betrag' : 'Preis braucht Betrag gesamt und pro Person';
	if (x.currency !== 'EUR') return 'Nur EUR';
	if (x.tool !== undefined && (typeof x.tool !== 'string' || !Object.hasOwn(QUELLEN.quellen, x.tool))) return 'Preiswerkzeug ungültig';
	if (x.link != null && !url(x.link)) return 'Buchungslink ungültig';
	if (x.note != null && !str(x.note, 500)) return 'Hinweis zu lang';
	return null;
}

/** null = in Ordnung, sonst der Grund. */
export function validate(kind: Kind, d: unknown): string | null {
	if (!d || typeof d !== 'object' || Array.isArray(d)) return 'Kein Objekt';
	const o = d as Record<string, unknown>;
	if (typeof o.id !== 'string' || !ID.test(o.id)) return 'Ungültige ID';
	if (kind === 'event') {
		const e = d as Event;
		if (!str(e.name, 120, 1) || !str(e.place, 120, 1)) return 'Projektwoche braucht Name und Zielort';
		if (!num(e.lat, -90, 90) || !num(e.lon, -180, 180)) return 'Zielkoordinaten fehlen';
		if (!station(e.station)) return 'Zielbahnhof ungültig';
		if (!Array.isArray(e.airports) || e.airports.length > 5 || !e.airports.every((a) => /^[A-Z]{3}$/.test(a))) return 'Zielflughäfen als Liste dreistelliger Kürzel';
		if (!isDate(e.arrivalDate) || !isDate(e.departureDate) || e.departureDate < e.arrivalDate) return 'An- und Abreisetag ungültig';
		if (!isTime(e.latestArrival) || !isTime(e.earliestDeparture)) return 'Späteste Ankunft und früheste Abfahrt als HH:MM';
		if (!int(e.programYear, 2021, 2040) || !num(e.flightFromHours, 0, 72) || !str(e.tz, 60, 1)) return 'Programmjahr, Flugschwelle oder Zeitzone ungültig';
	} else if (kind === 'school') {
		const s = d as School;
		if (!str(s.name, 120, 1) || !str(s.place, 120, 1) || !/^[A-Z]{2}$/.test(String(s.country))) return 'Schule braucht Name, Ort und Land';
		if ((s.lat === null) !== (s.lon === null) || (s.lat !== null && (!num(s.lat, -90, 90) || !num(s.lon, -180, 180)))) return 'Koordinaten ungültig';
		if (!station(s.station)) return 'Startbahnhof ungültig';
		if (!Array.isArray(s.airports) || s.airports.length > 5 || !s.airports.every((a) => /^[A-Z]{3}$/.test(a))) return 'Flughäfen als Liste dreistelliger Kürzel';
		if (typeof s.confirmed !== 'boolean' || (s.confirmed && s.lat === null)) return 'Bestätigt geht nur mit Koordinaten';
	} else if (kind === 'group') {
		const g = d as Group;
		if (!str(g.event, 120, 1) || !str(g.school, 120, 1)) return 'Gruppe braucht Projektwoche und Schule';
		if (!int(g.students, 0, 60) || !int(g.adults, 0, 20) || g.students + g.adults < 1) return 'Personenzahlen ungültig';
		if (!str(g.ages, 60) || !int(g.extraDay, 0, 1)) return 'Altersgruppen oder Zusatztag ungültig';
		if (g.budget !== null && (!num(g.budget?.green, 0, 1e7) || !num(g.budget?.nonGreen, 0, 1e7) || !str(g.budget?.source, 400, 1) || !iso(g.budget?.at))) return 'Budget ohne Betrag, Quelle oder Zeit';
	} else if (kind === 'option') {
		const p = d as Option;
		if (!str(p.group, 120, 1) || !DIRS.includes(p.dir) || !MODES.includes(p.mode)) return 'Option braucht Gruppe, Richtung und Verkehrsmittel';
		if (p.violations !== undefined && (!Array.isArray(p.violations) || p.violations.length > 5 || !p.violations.every((v) => str(v, 200)))) return 'Verstöße ungültig';
		if (p.dayNote !== undefined && p.dayNote !== null && !str(p.dayNote, 200)) return 'Tageshinweis ungültig';
		if (!int(p.minutes, 0, 20000) || !int(p.transfers, 0, 30) || !Array.isArray(p.legs) || p.legs.length > 40) return 'Dauer, Umstiege oder Teilstrecken ungültig';
		if (p.legs.some((leg) => leg?.product !== undefined && !str(leg.product, 30))) return 'Verkehrsmittel ungültig';
		if (!isDate(p.requestedDate) || !isDate(p.date) || typeof p.substitute !== 'boolean' || typeof p.selected !== 'boolean') return 'Reisetag oder Kennzeichen ungültig';
		if (!p.source || !str(p.source.name, 200, 1) || !iso(p.source.at)) return 'Option ohne Quelle und Abfragezeit';
		if (!Array.isArray(p.prices) || p.prices.length > 20) return 'Preise müssen eine Liste sein';
		for (const x of p.prices) { const why = priceError(x); if (why) return why; }
		if (!p.prices.some((x) => x.status === 'schaetzung')) return 'Jede Option braucht eine Preisschätzung';
		if (!Array.isArray(p.links) || !p.links.every((l) => str(l.label, 80, 1) && url(l.url))) return 'Links ungültig';
		if (!Array.isArray(p.hints) || !p.hints.every((l) => str(l.text, 200, 1) && url(l.url))) return 'Hinweise ungültig';
	} else return 'Unbekannte Art';
	return null;
}

/** Rangfolge, welcher Preis einer Option gilt: Handeingabe vor Anbieter vor KI-Recherche vor Schätzung. */
const PRIO = PRICE_PRIORITY;
export function bestPrice(o: Option): Price | null {
	for (const s of PRIO) { const p = o.prices.find((x) => x.status === s && x.total !== null); if (p) return p; }
	return null;
}

// ---------- Speicher und Umgebung (in der Function: Supabase; in Tests: im Speicher) ----------
export interface ProviderState { month?: string | null; monthCount?: number; pausedUntil?: string | null; blockedAt: string | null; reason: string | null; day: string | null; count: number; lastAt: string | null; lastError: string | null }
export type LogState = 'gestartet' | 'cache' | 'ok' | 'leer' | 'fehler' | 'uebersprungen';
export interface LogEntry {
	run: string; event: string | null; group: string | null; provider: string; job: string; state: LogState;
	ms: number; costCents: number; summary: string; cached: boolean; input?: unknown; output?: unknown;
}
export interface LogEvent extends Omit<LogEntry, 'input' | 'output'> { id: number; at: string }
export interface RunSummary {
	run: string; startedAt: string; endedAt: string | null; events: number; errors: number; skipped: number; costCents: number;
}
export interface Claim { ok: boolean; waitMs: number; reason?: 'day' | 'month' | 'busy' | 'cap' | 'off'; lease?: string }
export interface Store {
	list<T extends AnyDoc>(kind: Kind): Promise<T[]>;
	put(kind: Kind, doc: AnyDoc): Promise<void>;
	remove(kind: Kind, id: string): Promise<void>;
	cacheGet(provider: string, key: string): Promise<{ response: unknown; at: string } | null>;
	cachePut(provider: string, key: string, request: string, response: unknown): Promise<void>;
	/** Platz im Abfragelimit reservieren: wie lange warten, oder Tageslimit erreicht */
	claim(provider: string, intervalMs: number, dayLimit: number | null, monthLimit: number | null,
		cost?: { perCallCents: number; capCents: number | null }): Promise<Claim>;
	release?(provider: string, lease: string): Promise<void>;
	block(provider: string, reason: string): Promise<void>;
	pause(provider: string, until: string): Promise<void>;
	setProvider(provider: string, enabled: boolean | null, event?: string): Promise<void>;
	switches(event?: string): Promise<Record<string, boolean>>;
	states(): Promise<Record<string, ProviderState>>;
	monthCosts(): Promise<Record<string, number>>;
	log(e: LogEntry): Promise<void>;
	logs(limit: number): Promise<unknown[]>;
	prune(days: number): Promise<void>;
	runLog(run: string, after: number): Promise<LogEvent[]>;
	logDetail(id: number): Promise<{ input: unknown; output: unknown } | null>;
	runs(event: string, limit: number): Promise<RunSummary[]>;
}
export interface Env {
	store: Store;
	fetch: typeof fetch;
	now: () => Date;
	sleep: (ms: number) => Promise<void>;
	/** Kontaktadresse für den User-Agent; ohne sie fragt kein Modul im Netz an */
	contact: string | null;
	/** true = nichts im Netz anfragen, nur Zwischenspeicher */
	offline?: boolean;
	secret(name: string): string | null | Promise<string | null>;
	base(name: string): string | null;
}
export class Fail extends Error {
	status: number;
	constructor(message: string, status = 422) { super(message); this.status = status; }
}
