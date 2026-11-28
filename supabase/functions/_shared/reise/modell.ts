/**
 * Datenmodell und Prüfregeln. Jedes Objekt wird vor dem Speichern hier geprüft –
 * egal ob der Auftrag von der Oberfläche oder vom MCP-Server kommt.
 *
 * Es gibt kein Feld für Namen von Personen. Belegdateien können personenbezogene
 * Daten enthalten und liegen deshalb im privaten Speicher des Arbeitsbereichs.
 */
import { DIRS, isDate, isTime, MODES, PRICE_PRIORITY, STATUS, type Budget, type Dir, type Mode, type Status, QUELLEN } from './rechnen.ts';

export type Kind = 'event' | 'school' | 'group' | 'option' | 'beleg' | 'belegpreis';
export const KINDS: Kind[] = ['event', 'school', 'group', 'option', 'beleg', 'belegpreis'];

export interface Station { name: string; id: string; lat: number; lon: number }
export interface Event {
	id: string; name: string; place: string; lat: number; lon: number; station: Station | null; airports: string[];
	arrivalDate: string; departureDate: string; latestArrival: string; earliestDeparture: string;
	programYear: number; flightFromHours: number; tz: string;
	schlusszahlung?: string | null; zuschussBis60000?: boolean;
}
export interface School {
	id: string; name: string; place: string; country: string; lat: number | null; lon: number | null;
	station: Station | null; airports: string[]; confirmed: boolean;
}
export interface Group {
	id: string; event: string; school: string; students: number; adults: number; ages: string; extraDay: number;
	budget: Budget | null; substitute: Partial<Record<Dir, string>>; notes: Partial<Record<string, string>>;
	/** Strecke und Fahrzeit auf der Straße, je Fahrzeug mit Quelle und Stand */
	road?: Partial<Record<Fahrzeug, Road>>;
}
export const FAHRZEUGE = ['pkw', 'reisebus'] as const;
export type Fahrzeug = (typeof FAHRZEUGE)[number];
/** `minutes` enthält die Pausen; `basis` sagt, ob die Strecke geroutet oder aus der Luftlinie geschätzt ist. */
export interface Road { km: number; minutes: number; breakMinutes: number; basis: 'schaetzung' | 'route'; source: string; at: string; notes: string[] }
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
export const BELEG_MODES = [...MODES, 'reisebus', 'pkw', 'sonstig'] as const;
export type BelegMode = (typeof BELEG_MODES)[number];
export const BELEG_ARTEN = ['pdf', 'bild', 'email', 'excel', 'sonstig'] as const;
export const BELEG_TYPEN = ['ticket', 'rechnung', 'buchung', 'angebot', 'liste', 'abrechnung', 'unbekannt'] as const;
export const BELEG_STATUS = ['neu', 'pruefen', 'fertig', 'verworfen'] as const;
export const BELEG_DATEIBYTES = 11 * 1024 * 1024;
export const BELEG_BUCKET = 'reise-belege';
export const BELEG_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const BELEG_MEDIEN = [
	'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'message/rfc822', 'text/csv', BELEG_XLSX,
	'application/octet-stream'
] as const;
export type BelegMedia = (typeof BELEG_MEDIEN)[number];
export const BESONDERHEITEN = ['lehrerwechsel', 'mehrere_startorte', 'sonstiges'] as const;
export interface Beleg {
	id: string; sha256: string; art: (typeof BELEG_ARTEN)[number]; typ: (typeof BELEG_TYPEN)[number];
	datei: { media: BelegMedia; bytes: number } | null;
	abzug: number | null;
	anmerkung: string; // Keine Personennamen.
	lesefehler: string | null;
	erledigtAm: string | null;
	bezeichnung: string; // Keine Personennamen.
	seiten: number | null; eingang: string; summe: number | null; waehrung: string | null; status: (typeof BELEG_STATUS)[number];
}
export interface FeldInfo { fundstelle: string; konfidenz: number }
export interface Belegpreis {
	id: string; beleg: string; seite: number | null; school: string | null; event: string | null;
	ziel: { name: string; lat: number; lon: number } | null;
	dir: Dir | 'beide'; mode: BelegMode; von: string; nach: string; betrag: number; waehrung: string;
	kurs: number | null; kursDatum: string | null; kursQuelle: string | null; betragEur: number | null;
	jugendliche: number; erwachsene: number; proPersonEur: number | null; km: number | null;
	tarif: string; // Keine Personennamen.
	gruppentarif: boolean | null; buchungsdatum: string | null; reisedatum: string; vorlaufTage: number | null;
	buchungHash: string | null; herkunft: 'hand' | 'tabelle' | 'ki'; felder: Record<string, FeldInfo>;
	hinweise: string[]; geprueft: boolean;
	notiz: string; // Keine Personennamen.
	route: string; // Keine Personennamen.
	besonderheit: (typeof BESONDERHEITEN)[number] | null;
	besonderheitText: string;
	zaehlt: boolean;
	at: string;
}
type KorrekturSkalar = string | number | boolean | null;
type KorrekturWert = KorrekturSkalar | Record<string, KorrekturSkalar>;
export interface Korrektur {
	beleg: string; preis: string | null; art: 'feld' | 'neu' | 'geloescht' | 'beleg' | 'zuordnung'; feld: string | null;
	vorher: KorrekturWert; nachher: KorrekturWert; herkunft: Belegpreis['herkunft'];
	konfidenz: number | null; hinweise: string[]; belegTyp: Beleg['typ'];
}
export interface KorrekturEintrag extends Korrektur { id: number; at: string }
export type AnyDoc = Event | School | Group | Option | Beleg | Belegpreis;
export const BELEG_STANDARD = { datei: null, abzug: null, anmerkung: '', lesefehler: null, erledigtAm: null };
export const BELEGPREIS_STANDARD = { route: '', besonderheit: null, besonderheitText: '', zaehlt: true };

/** Dokumente vor Einführung der Korrekturansicht bleiben ohne Datenmigration benutzbar. */
export function mitStandard<T extends AnyDoc>(kind: Kind, doc: T): T {
	if (kind === 'beleg') return { ...BELEG_STANDARD, ...doc };
	if (kind === 'belegpreis') return { ...BELEGPREIS_STANDARD, ...doc };
	return doc;
}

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

export const belegDatum = (v: unknown): v is string =>
	isDate(v) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
export const belegHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const isCurrency = (v: unknown): v is string => typeof v === 'string' && /^[A-Z]{3}$/.test(v);
const belegIso = (v: unknown) => iso(v) && typeof v === 'string' && belegDatum(v.slice(0, 10))
	&& /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(v);
const nullable = (v: unknown, check: (value: unknown) => boolean) => v === null || check(v);
const id = (v: unknown) => typeof v === 'string' && ID.test(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fields = (value: Record<string, unknown>, keys: string) => Object.keys(value).every((key) => keys.split(' ').includes(key));
const page = (v: unknown) => int(v, 1, 100000);
const amount = (v: unknown) => num(v, 0, 1e6);
const money = (v: unknown) => num(v, 0, Number.MAX_SAFE_INTEGER);

const BELEG_KEYS = 'id sha256 art typ bezeichnung seiten eingang summe waehrung status datei abzug anmerkung lesefehler erledigtAm';
const FARE_KEYS = 'id beleg seite school event ziel dir mode von nach betrag waehrung kurs kursDatum kursQuelle betragEur '
	+ 'jugendliche erwachsene proPersonEur km tarif gruppentarif buchungsdatum reisedatum vorlaufTage buchungHash herkunft felder hinweise geprueft notiz at route besonderheit besonderheitText zaehlt';

function belegError(b: Beleg, source: Record<string, unknown>): string | null {
	if (!fields(source, BELEG_KEYS)) return 'Beleg enthält unbekannte Felder.';
	if (!belegHash(b.sha256)) return 'SHA-256 des Belegs ungültig.';
	if (!BELEG_ARTEN.includes(b.art) || !BELEG_TYPEN.includes(b.typ) || !BELEG_STATUS.includes(b.status)) return 'Belegart, Typ oder Status ungültig.';
	if (!str(b.bezeichnung, 120, 1) || !nullable(b.seiten, page) || !belegIso(b.eingang)) return 'Bezeichnung, Seiten oder Eingangsdatum ungültig.';
	if (!nullable(b.summe, amount) || !nullable(b.waehrung, isCurrency)) return 'Summe oder Währung des Belegs ungültig.';
	if (b.abzug !== undefined && !nullable(b.abzug, amount)) return 'Abzug der Teilnahmebeiträge ungültig.';
	if (b.anmerkung !== undefined && !str(b.anmerkung, 1000)) return 'Anmerkung zu lang.';
	if (b.lesefehler !== undefined && !nullable(b.lesefehler, v => str(v, 200))) return 'Lesefehler ungültig.';
	if (b.erledigtAm !== undefined && !nullable(b.erledigtAm, belegIso)) return 'Zeitpunkt der Erledigung ungültig.';
	// Vor der Einführung des Dateispeichers gespeicherte Belege haben noch kein Feld datei.
	if (b.datei !== undefined && b.datei !== null && (!object(b.datei) || !fields(b.datei, 'media bytes')
		|| !BELEG_MEDIEN.includes(b.datei.media) || !int(b.datei.bytes, 1, BELEG_DATEIBYTES))) return 'Belegdatei ungültig.';
	return null;
}

function fareError(f: Belegpreis, source: Record<string, unknown>): string | null {
	if (!fields(source, FARE_KEYS)) return 'Belegpreis enthält unbekannte Felder.';
	const target = (z: unknown) => object(z) && fields(z, 'name lat lon') && str(z.name, 120, 1) && num(z.lat, -90, 90) && num(z.lon, -180, 180);
	if (!id(f.beleg) || !nullable(f.seite, page) || !nullable(f.school, id) || !nullable(f.event, id) || !nullable(f.ziel, target)) {
		return 'Beleg, Seite oder Zuordnung ungültig.';
	}
	if ((!DIRS.includes(f.dir as Dir) && f.dir !== 'beide') || !BELEG_MODES.includes(f.mode) || !str(f.von, 120) || !str(f.nach, 120)) {
		return 'Richtung, Verkehrsmittel oder Orte ungültig.';
	}
	if (!amount(f.betrag) || !isCurrency(f.waehrung)) return 'Betrag oder Währung ungültig.';
	if ((f.route !== undefined && !str(f.route, 300)) || (f.besonderheitText !== undefined && !str(f.besonderheitText, 200))
		|| (f.besonderheit != null && !BESONDERHEITEN.includes(f.besonderheit))
		|| (f.zaehlt !== undefined && typeof f.zaehlt !== 'boolean')) return 'Reiseweg oder Sonderfall ungültig.';
	if (!int(f.jugendliche, 0, 60) || !int(f.erwachsene, 0, 20)
		|| (f.zaehlt !== false && f.jugendliche + f.erwachsene < 1)) return 'Personenzahlen ungültig.';
	if (!nullable(f.kurs, (v) => typeof v === 'number' && v > 0 && Number.isFinite(v))
		|| !nullable(f.kursDatum, belegDatum) || !nullable(f.kursQuelle, (v) => str(v, 300, 1))) return 'Kursangaben ungültig.';
	if (!nullable(f.betragEur, money) || !nullable(f.proPersonEur, money) || !nullable(f.km, (v) => num(v, 0, 20020))) return 'Berechnete Beträge oder Distanz ungültig.';
	if (!str(f.tarif, 120) || !nullable(f.gruppentarif, (v) => typeof v === 'boolean')) return 'Tarif ungültig.';
	if (!nullable(f.buchungsdatum, belegDatum) || !belegDatum(f.reisedatum) || !nullable(f.vorlaufTage, (v) => Number.isSafeInteger(v))) return 'Reise- oder Buchungsdatum ungültig.';
	if (!nullable(f.buchungHash, belegHash) || !['hand', 'tabelle', 'ki'].includes(f.herkunft)) return 'Buchungshash oder Herkunft ungültig.';
	if (!object(f.felder) || Object.keys(f.felder).length > 30 || !Object.entries(f.felder).every(([key, v]) =>
		/^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(key) && !/^(name|filename|bookingNumber)$/i.test(key) && object(v)
		&& fields(v, 'fundstelle konfidenz') && str(v.fundstelle, 200) && num(v.konfidenz, 0, 1))) return 'Fundstellen oder Konfidenz ungültig.';
	if (!Array.isArray(f.hinweise) || f.hinweise.length > 40 || !f.hinweise.every((v) => str(v, 300))
		|| typeof f.geprueft !== 'boolean' || !str(f.notiz, 300) || !belegIso(f.at)) return 'Hinweise, Prüfung, Notiz oder Stand ungültig.';
	if (f.geprueft && f.zaehlt !== false && (f.school === null || f.ziel === null || f.betragEur === null || f.proPersonEur === null || f.km === null)) {
		return 'Zum Prüfen fehlen Schule, Zielort, Euro-Betrag, Preis pro Person oder Luftlinie.';
	}
	return null;
}

/** null = in Ordnung, sonst der Grund. */
export function validate(kind: Kind, d: unknown): string | null {
	if (!d || typeof d !== 'object' || Array.isArray(d)) return 'Kein Objekt';
	const o = d as Record<string, unknown>;
	if (typeof o.id !== 'string' || !ID.test(o.id)) return 'Ungültige ID';
	if (kind === 'beleg') return belegError(d as Beleg, o);
	if (kind === 'belegpreis') return fareError(d as Belegpreis, o);
	if (kind === 'event') {
		const e = d as Event;
		if (e.schlusszahlung !== undefined && !nullable(e.schlusszahlung, belegDatum)) return 'Datum der Schlusszahlung ungültig.';
		if (e.zuschussBis60000 !== undefined && typeof e.zuschussBis60000 !== 'boolean') return 'Zuschusskennzeichen ungültig.';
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
		if (g.road !== undefined) {
			if (!object(g.road) || Object.keys(g.road).some((key) => !FAHRZEUGE.some((f) => f === key))) return 'Straßenangaben ungültig';
			for (const r of Object.values(g.road)) {
				if (!object(r) || !num(r.km, 0, 20000) || !int(r.minutes, 0, 100000) || !int(r.breakMinutes, 0, 100000)
					|| (r.basis !== 'schaetzung' && r.basis !== 'route') || !str(r.source, 200, 1) || !iso(r.at)
					|| !Array.isArray(r.notes) || r.notes.length > 5 || !r.notes.every((n) => str(n, 300))) return 'Straßenangabe ohne Strecke, Quelle oder Stand';
			}
		}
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
	/** Schlüssel der Werkzeuge liegen im Tresor des Arbeitsbereichs. Namen und Zeitpunkt sind lesbar, Werte nur für den Abruf. */
	keyNames?(): Promise<Record<string, string>>;
	keyGet?(name: string): Promise<string | null>;
	keySet?(name: string, value: string): Promise<void>;
	keyDelete?(name: string): Promise<void>;
	correctionAdd?(eintraege: Korrektur[]): Promise<void>;
	corrections?(limit: number): Promise<KorrekturEintrag[]>;
}
export interface DateiToken { bucket: string; path: string; token: string }
export interface Files {
	/** Token für einen Upload an den Pfad des geprüften Arbeitsbereichs. */
	uploadToken(sha256: string): Promise<DateiToken>;
	viewToken(sha256: string, seconds: number): Promise<DateiToken>;
	read(sha256: string): Promise<Uint8Array | null>;
	remove(sha256s: string[]): Promise<void>;
	list(): Promise<{ sha256: string; at: string }[]>;
}
export interface Env {
	store: Store;
	files: Files;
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
