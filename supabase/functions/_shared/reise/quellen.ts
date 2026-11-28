/**
 * Werkzeuge und ihre gemeinsame Netzabfrage. Ein Modul erhält nur den eigenen Zugang.
 * 429 und Serverfehler erlauben einen Wiederholungsversuch. 451 und Sperrseiten
 * blockieren sofort, 403 bei Werkzeugen ohne Schlüssel ebenso. Bot-Schutz wird nie umgangen.
 */
import { Fail, FAHRZEUGE, isCurrency, type Env, type Fahrzeug, type Leg, type Option, type LogState, type Belegpreis, type School } from './modell.ts';
import {
	addDays, airportsNear, DIRS, EINST, estimate, hash, haversine, isDate, isTime, MODES, QUELLEN,
	zonedToUtc, type Dir, type Mode, type Pos
} from './rechnen.ts';

import REGIOJET from './config/regiojet_orte.json' with { type: 'json' };

import { tarif, type Verbindung, type TarifAbschnitt } from './tarif.ts';

import { belegAnzahl, belegStatistik, mitSchulen, type StatistikPreis } from './belege.ts';

export interface QCfg {
	name: string; kategorie: string; rechtsstatus: string; liefert: string; reihenfolge: number;
	an: boolean; modul: boolean; lauf: boolean; nur_auf_klick: boolean; schluessel: string | null;
	abstand_ms: number; tageslimit: number | null; monatslimit: number | null; cache_stunden: number;
	kosten_cent_je_aufruf: number; monatsdeckel_cent: number | null;
	basis?: string; basis_env?: string; nachweis?: string; bedingungen?: string; nutzung_hinweis?: string; buchungsfenster_tage?: number;
	/** Seite, auf der man den Schlüssel bekommt, und ein Satz dazu */
	schluessel_url?: string; schluessel_hinweis?: string;
}
export const Q: Record<string, QCfg> = QUELLEN.quellen;

interface WerkzeugOrt { lat: number; lon: number; name?: string; land?: string; iata?: string }

export interface Eingabe {
	von: WerkzeugOrt;
	nach: WerkzeugOrt;
	datum: string; zeit?: string; richtung?: Dir; verkehrsmittel?: Mode;
	personen?: { jugendliche: number; erwachsene: number }; zeitzone?: string; verbindung?: Verbindung; waehrung?: string;
	/** nur für die Straße: Pkw oder Reisebus */
	fahrzeug?: Fahrzeug;
}
export type Abschluss = 'ok' | 'leer' | 'fehler' | 'uebersprungen';
export interface Ergebnis<T = unknown> {
	status: Abschluss; daten: T | null; quelle: string; stand: string; kosten: number;
	kurz: string; grund?: string; cache: boolean; veraltet: boolean;
}
export interface Lauf { run: string; event?: string; group?: string; job?: string; fresh?: boolean }
interface NetzOptionen { headers?: HeadersInit }
interface ModulCtx {
	get(url: string | URL, options?: NetzOptionen): Promise<unknown>;
	post(url: string | URL, body: unknown, options?: NetzOptionen): Promise<unknown>;
	secret(): Promise<string | null>;
	basis: string;
	now(): Date;
	belegpreise(): Promise<StatistikPreis[]>;
}
interface ModulResult { daten: unknown; leer: boolean; kurz: string; kosten?: number }
export interface Modul { beispiel: Eingabe; run(ctx: ModulCtx, eingabe: Eingabe): Promise<ModulResult> }

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const coord = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const count = (value: unknown, max: number) => coord(value, 0, max) && Number.isInteger(value);
const place = (value: unknown) => record(value) && coord(value.lat, -90, 90) && coord(value.lon, -180, 180)
	&& (value.name === undefined || (typeof value.name === 'string' && value.name.length <= 120))
	&& (value.land === undefined || (typeof value.land === 'string' && /^[A-Z]{2}$/.test(value.land)));

const isIata = (value: unknown): value is string =>
	typeof value === 'string' && value.length === 3 && /^[A-Z]{3}$/.test(value);

const legFields = ['produkt', 'vonHalt', 'nachHalt', 'zeitzone'] as const;
const isoTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 40
	&& /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

function validConnection(value: unknown): boolean {
	if (!record(value) || !isoTime(value.ab) || !isoTime(value.an) || Date.parse(value.an) < Date.parse(value.ab)) return false;
	return Array.isArray(value.abschnitte) && value.abschnitte.length <= 40 && value.abschnitte.every((leg) =>
		record(leg) && legFields.every((key) => leg[key] === undefined || (typeof leg[key] === 'string' && leg[key].length <= 300)));
}

export function eingabeError(value: unknown): string | null {
	if (!record(value)) return 'Start und Ziel brauchen gültige Koordinaten.';
	for (const ort of [value.von, value.nach]) {
		if (record(ort) && ort.iata !== undefined && !isIata(ort.iata)) return 'Ungültiger Flughafencode.';
		if (!place(ort)) return 'Start und Ziel brauchen gültige Koordinaten.';
	}
	if (!isDate(value.datum) || new Date(value.datum + 'T00:00:00Z').toISOString().slice(0, 10) !== value.datum) return 'Ungültiges Datum.';
	if (value.zeit !== undefined && !isTime(value.zeit)) return 'Die Zeit muss HH:MM sein.';
	if (value.richtung !== undefined && !DIRS.includes(value.richtung as Dir)) return 'Ungültige Richtung.';
	if (value.verkehrsmittel !== undefined && !MODES.includes(value.verkehrsmittel as Mode)) return 'Ungültiges Verkehrsmittel.';
	if (value.personen !== undefined && (!record(value.personen) || !count(value.personen.jugendliche, 60) || !count(value.personen.erwachsene, 20))) {
		return 'Ungültige Personenzahlen.';
	}
	if (value.waehrung !== undefined && !isCurrency(value.waehrung)) return 'Ungültiger Währungscode.';
	if (value.fahrzeug !== undefined && !FAHRZEUGE.some((f) => f === value.fahrzeug)) return 'Ungültiges Fahrzeug.';
	if (value.verbindung !== undefined && !validConnection(value.verbindung)) return 'Ungültige Verbindung: Zeiten oder Abschnitte prüfen.';
	if (value.zeitzone !== undefined) {
		if (typeof value.zeitzone !== 'string' || !value.zeitzone || value.zeitzone.length > 60) return 'Ungültige Zeitzone.';
		try { new Intl.DateTimeFormat('de', { timeZone: value.zeitzone }); } catch { return 'Ungültige Zeitzone.'; }
	}
	return null;
}

const EXAMPLE: Eingabe = { von: { lat: 52.52, lon: 13.405, land: 'DE' }, nach: { lat: 53.55, lon: 9.99 }, datum: '2027-03-11' };

const transitous: Modul = {
	beispiel: EXAMPLE,
	async run(ctx, input) {
		const mode = input.verkehrsmittel ?? 'bahn';
		if (mode === 'flug') return { daten: { verbindungen: [] }, leer: true, kurz: 'Transitous kennt keine Flüge' };
		const time = zonedToUtc(input.datum, input.zeit ?? '12:00', input.zeitzone ?? EINST.zeitzone_ziel).toISOString();
		const coords = (pos: Eingabe['von']) => `${pos.lat},${pos.lon}`;
		const url = planUrl({ from: coords(input.von), to: coords(input.nach), time, arriveBy: input.richtung !== 'rueck', mode }, ctx.basis);
		const verbindungen = reducePlan(await ctx.get(url));
		return { daten: { verbindungen }, leer: !verbindungen.length, kurz: verbindungen.length ? `${verbindungen.length} Verbindungen` : 'keine Verbindung' };
	}
};
const formel: Modul = {
	beispiel: EXAMPLE,
	async run(_ctx, input) {
		const verkehrsmittel = input.verkehrsmittel ?? 'bahn';
		const personen = input.personen ?? { jugendliche: 0, erwachsene: 1 };
		const km = haversine(input.von, input.nach);
		const price = estimate(verkehrsmittel, km, input.von.land ?? '', personen.jugendliche + personen.erwachsene);
		return { daten: { proPerson: price.perPerson, gesamt: price.total, km, verkehrsmittel }, leer: false, kurz: 'Kilometerschätzung' };
	}
};
const tarifregel: Modul = {
	beispiel: {
		von: { lat: 50.94, lon: 6.96 }, nach: { lat: 51.22, lon: 6.79 }, datum: '2027-03-11',
		personen: { jugendliche: 6, erwachsene: 1 },
		verbindung: {
			ab: '2027-03-11T10:00:00+01:00', an: '2027-03-11T10:50:00+01:00',
			abschnitte: [{ produkt: 'REGIONAL_RAIL', vonHalt: 'de:05315:1', nachHalt: 'de:05111:1', zeitzone: 'Europe/Berlin' }]
		}
	},
	async run(_ctx, input) {
		if (!input.verbindung) return { daten: null, leer: true, kurz: 'Tarifregel braucht eine Verbindung' };
		const personen = input.personen ? input.personen.jugendliche + input.personen.erwachsene : 1;
		const result = tarif({ ...input.verbindung, reisetag: input.datum, personen });
		if (!result.ok) return { daten: null, leer: true, kurz: result.grund };
		return { daten: result, leer: false,
			kurz: `${result.name}, ${result.tickets} ${result.tickets === 1 ? 'Ticket' : 'Tickets'}, ${result.gesamt.toLocaleString('de-DE')} €` };
	}
};
export interface Referenzkurs { waehrung: string; kurs: number; kursDatum: string }
type EcbData = {
	dataSets?: { series?: Record<string, { observations?: Record<string, unknown[]> }> }[];
	structure?: { dimensions?: { observation?: { values?: { id?: string }[] }[] } };
};
const shortDate = (date: string) => date.split('-').reverse().join('.');
const decimal = (n: number, min = 2, max = min) => n.toLocaleString('de-DE', { minimumFractionDigits: min, maximumFractionDigits: max });

const ezb_kurs: Modul = {
	beispiel: { von: { lat: 0, lon: 0 }, nach: { lat: 0, lon: 0 }, datum: '2026-11-20', waehrung: 'RON' },
	async run(ctx, input) {
		const waehrung = input.waehrung;
		if (waehrung === 'EUR') return { daten: null, leer: true, kurz: 'Euro braucht keinen Kurs' };
		if (!waehrung) return { daten: null, leer: true, kurz: 'Währung fehlt' };
		const { datum } = input;
		const query = new URLSearchParams({ startPeriod: addDays(datum, -10), endPeriod: datum, format: 'jsondata' });
		const answer = await ctx.get(`${ctx.basis}/service/data/EXR/D.${waehrung}.EUR.SP00.A?${query}`) as EcbData | null;
		const obs = answer?.dataSets?.[0]?.series?.['0:0:0:0:0']?.observations;
		const dates = answer?.structure?.dimensions?.observation?.[0]?.values;
		let best: Referenzkurs | null = null;
		for (const [index, values] of Object.entries(obs ?? {})) {
			const kursDatum = dates?.[Number(index)]?.id, kurs = values?.[0];
			if (isDate(kursDatum) && kursDatum <= datum && typeof kurs === 'number' && Number.isFinite(kurs) && kurs > 0
				&& (!best || best.kursDatum < kursDatum)) best = { waehrung, kurs, kursDatum };
		}
		if (!best) return { daten: null, leer: true, kurz: 'Kein EZB-Referenzkurs gefunden' };
		return { daten: best, leer: false, kurz: `1 EUR = ${decimal(best.kurs, 0, 8)} ${waehrung} (${shortDate(best.kursDatum)})` };
	}
};

const belege_historie: Modul = {
	beispiel: EXAMPLE,
	async run(ctx, input) {
		const request = { von: input.von, nach: input.nach, land: input.von.land ?? input.nach.land, mode: input.verkehrsmittel ?? 'bahn' };
		const fares = await ctx.belegpreise(), stats = belegStatistik(fares, request);
		if (!stats) return { daten: null, leer: true, kurz: `zu wenige Belege (${belegAnzahl(fares, request)} von ${EINST.beleg_min_anzahl})` };
		const persons = input.personen && input.personen.jugendliche + input.personen.erwachsene;
		const { ebene, median, p25, p75, anzahl, aeltestesJahr } = stats;
		const daten = { ebene, median, p25, p75, anzahl, aeltestesJahr,
			...(ebene === 'land' ? { satzJeKm: stats.satzJeKm } : {}),
			...(persons === undefined ? {} : { gesamt: Math.round(median * persons * 100) / 100 }) };
		const level = stats.ebene === 'relation' ? 'Relation' : `Land ${request.land}`;
		return { daten, leer: false, kurz: `Median ${decimal(stats.median)} € je Person (${decimal(stats.p25)}–${decimal(stats.p75)} €), `
			+ `${stats.anzahl} Belege ab ${stats.aeltestesJahr}, ${level}` };
	}
};

// =====================================================================
// Straße: Strecke und Fahrzeit für Pkw und Reisebus. Kosten rechnet das Toolkit hier nicht.
// =====================================================================
export interface Strasse { km: number; fahrzeitMin: number; pausenMin: number; gesamtMin: number; grundlage: 'schaetzung' | 'route'; hinweise: string[] }
const stunden = (min: number) => `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
/**
 * Fahrzeit mit Pausen. Ohne gemessene Fahrzeit zählt die Durchschnittsgeschwindigkeit aus den Einstellungen.
 * Reisebus: 45 Minuten Pause nach 4,5 Stunden, höchstens 9 Stunden Lenkzeit am Tag (VO (EG) 561/2006).
 */
export function strasse(km: number, fahrzeug: Fahrzeug, grundlage: Strasse['grundlage'], fahrMin?: number): Strasse {
	const bus = fahrzeug === 'reisebus';
	const fahrzeitMin = Math.round(fahrMin ?? km / (bus ? EINST.reisebus_kmh : EINST.pkw_kmh) * 60);
	const block = (bus ? EINST.reisebus_pause_nach_h : EINST.pkw_pause_nach_h) * 60;
	const pausenMin = Math.max(0, Math.ceil(fahrzeitMin / block) - 1) * (bus ? EINST.reisebus_pause_min : EINST.pkw_pause_min);
	const hinweise = bus && fahrzeitMin > EINST.reisebus_lenkzeit_max_h * 60
		? [`über ${EINST.reisebus_lenkzeit_max_h} h Lenkzeit: zweite Fahrerin, zweiter Fahrer oder Übernachtung nötig`] : [];
	return { km: Math.round(km), fahrzeitMin, pausenMin, gesamtMin: fahrzeitMin + pausenMin, grundlage, hinweise };
}
export const strasseKurz = (r: Strasse) => `ca. ${r.km.toLocaleString('de-DE')} km, ${stunden(r.gesamtMin)}`
	+ (r.pausenMin ? ` (davon ${r.pausenMin} min Pause)` : '')
	+ (r.grundlage === 'schaetzung' ? ` · geschätzt aus der Luftlinie × ${decimal(EINST.strasse_umweg_faktor, 1, 2)}` : ' · Route auf der Straße');
const strassenModell = (fahrzeug: Fahrzeug): Modul => ({
	beispiel: EXAMPLE,
	async run(_ctx, input) {
		const luft = haversine(input.von, input.nach);
		const daten = strasse(luft * EINST.strasse_umweg_faktor, fahrzeug, 'schaetzung');
		return { daten: { ...daten, luftlinieKm: Math.round(luft) }, leer: false, kurz: strasseKurz(daten) };
	}
});

const FLUG_BEISPIEL: Eingabe = {
	von: { lat: 50.04, lon: 8.56, iata: 'FRA' },
	nach: { lat: 38.77, lon: -9.13, iata: 'LIS' },
	datum: '2027-03-11'
};
export type FlugWerkzeug = 'duffel' | 'serpapi_flights' | 'aerodatabox';
export const isFlugWerkzeug = (id: unknown): id is FlugWerkzeug =>
	id === 'duffel' || id === 'serpapi_flights' || id === 'aerodatabox';

const flugIata = (ort: WerkzeugOrt) => ort.iata ?? airportsNear(ort, EINST.flug_umkreis_km, 1)[0]?.iata;
const flugOrtFehlt = () => ({
	daten: null, leer: true, kurz: `kein Flughafen im Umkreis von ${EINST.flug_umkreis_km} km`
});

const ors_strasse: Modul = {
	beispiel: { ...EXAMPLE, fahrzeug: 'pkw' },
	async run(ctx, input) {
		const fahrzeug = input.fahrzeug ?? 'pkw';
		const profil = fahrzeug === 'reisebus' ? 'driving-hgv' : 'driving-car';
		const coords = (ort: WerkzeugOrt) => [ort.lon, ort.lat];
		const body = {
			coordinates: [coords(input.von), coords(input.nach)],
			instructions: false, geometry: false,
			...(fahrzeug === 'reisebus' ? { options: { vehicle_type: 'bus' } } : {})
		};
		const headers = { Authorization: (await ctx.secret()) ?? '' };
		const response = await ctx.post(`${ctx.basis}/v2/directions/${profil}`, body, { headers }) as {
			routes?: { summary?: { distance?: number; duration?: number } }[];
		} | null;
		const { distance, duration } = response?.routes?.[0]?.summary ?? {};
		if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0
			|| typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
			return { daten: null, leer: true, kurz: 'keine Route gefunden' };
		}
		const daten = strasse(distance / 1000, fahrzeug, 'route', duration / 60);
		return { daten, leer: false, kurz: strasseKurz(daten) };
	}
};

export interface FlugAngebot {
	betrag: number; waehrung: string; proPerson: number; airline: string;
	fluege: string[]; ab: string; an: string; umstiege: number;
	gueltigBis?: string; dauerMin?: number;
}
export interface FlugAngebote { abgefragtePersonen: number; angebote: FlugAngebot[]; testmodus?: boolean }

const duffelPersonen = (input: Eingabe) => {
	const { erwachsene = 0, jugendliche = 0 } = input.personen ?? {};
	return Math.max(1, Math.min(9, erwachsene + jugendliche));
};
export const umstiegeText = (n: number) => n === 0 ? 'direkt' : n === 1 ? '1 Umstieg' : `${n} Umstiege`;

function flugAngebote(angebote: FlugAngebot[], abgefragtePersonen: number, testmodus?: boolean): ModulResult {
	const sortiert = angebote.sort((a, b) => a.betrag - b.betrag);
	const daten: FlugAngebote = {
		abgefragtePersonen, angebote: sortiert.slice(0, 5),
		...(testmodus === undefined ? {} : { testmodus })
	};
	const angebot = sortiert[0];
	if (!angebot) return { daten, leer: true, kurz: 'kein Flugangebot gefunden' };
	const prefix = testmodus ? 'TESTMODUS – keine echten Preise: ' : '';
	const info = [angebot.airline, umstiegeText(angebot.umstiege)].filter(Boolean).join(', ');
	const anzahl = `${sortiert.length} ${sortiert.length === 1 ? 'Angebot' : 'Angebote'}`;
	const kurz = `${prefix}ab ${decimal(angebot.proPerson)} ${angebot.waehrung} je Person (${info}) · ${anzahl}`;
	return { daten, leer: false, kurz };
}

interface DuffelSegment {
	marketing_carrier?: { iata_code?: string };
	marketing_carrier_flight_number?: string;
	departing_at?: string;
	arriving_at?: string;
}
interface DuffelAngebot {
	total_amount?: string; total_currency?: string; owner?: { name?: string };
	slices?: { segments?: DuffelSegment[] }[]; expires_at?: string;
}
const duffel: Modul = {
	beispiel: FLUG_BEISPIEL,
	async run(ctx, input) {
		const { iata: origin } = input.von;
		const { iata: destination } = input.nach;
		if (!origin || !destination) return flugOrtFehlt();
		const n = duffelPersonen(input);
		const headers = {
			Authorization: `Bearer ${await ctx.secret()}`, 'Duffel-Version': 'v2', Accept: 'application/json'
		};
		const url = `${ctx.basis}/air/offer_requests?return_offers=true&supplier_timeout=15000`;
		const response = await ctx.post(url, { data: {
			slices: [{ origin, destination, departure_date: input.datum }],
			passengers: Array.from({ length: n }, () => ({ type: 'adult' })),
			cabin_class: 'economy', max_connections: 1
		} }, { headers }) as { data?: { live_mode?: boolean; offers?: DuffelAngebot[] } } | null;
		const angebote = (response?.data?.offers ?? []).flatMap((offer): FlugAngebot[] => {
			const waehrung = offer.total_currency;
			const betrag = offer.total_amount?.trim() ? Number(offer.total_amount) : NaN;
			const seg = offer.slices?.[0]?.segments ?? [];
			if (!isCurrency(waehrung) || !Number.isFinite(betrag) || betrag < 0 || !seg.length) return [];
			const fluege = seg.flatMap(s => {
				const carrier = s.marketing_carrier?.iata_code;
				const nummer = s.marketing_carrier_flight_number;
				return carrier && nummer ? [`${carrier} ${nummer}`] : [];
			});
			return [{
				betrag, waehrung, proPerson: Math.round(betrag / n * 100) / 100, airline: offer.owner?.name ?? '',
				fluege, ab: seg[0].departing_at ?? '', an: seg.at(-1)?.arriving_at ?? '',
				umstiege: seg.length - 1, gueltigBis: offer.expires_at ?? ''
			}];
		});
		return flugAngebote(angebote, n, response?.data?.live_mode === false);
	}
};

interface SerpFlug {
	airline?: string; flight_number?: string;
	departure_airport?: { time?: string }; arrival_airport?: { time?: string };
}
interface SerpAngebot { price?: number; flights?: SerpFlug[]; total_duration?: number }

const serpapi_flights: Modul = {
	beispiel: FLUG_BEISPIEL,
	async run(ctx, input) {
		const { iata: departure_id } = input.von;
		const { iata: arrival_id } = input.nach;
		if (!departure_id || !arrival_id) return flugOrtFehlt();
		const key = await ctx.secret();
		const query = new URLSearchParams({
			engine: 'google_flights', type: '2', departure_id, arrival_id, outbound_date: input.datum,
			adults: '1', currency: 'EUR', hl: 'de', gl: 'de', api_key: key ?? ''
		});
		const data = await ctx.get(`${ctx.basis}/search?${query}`) as {
			best_flights?: SerpAngebot[]; other_flights?: SerpAngebot[]; error?: string;
		} | null;
		if (typeof data?.error === 'string') {
			if (data.error.includes("hasn't returned any results")) return flugAngebote([], 1);
			const message = String(redact(data.error, secretVariants(key))).slice(0, 200);
			throw new ToolStop(`SerpApi Flights: ${message}`);
		}
		const angebote = [...data?.best_flights ?? [], ...data?.other_flights ?? []].flatMap((offer): FlugAngebot[] => {
			const { price, flights } = offer;
			if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) return [];
			const seg = flights ?? [];
			return [{
				betrag: price, waehrung: 'EUR', proPerson: price, airline: seg[0]?.airline ?? '',
				fluege: seg.flatMap(f => f.flight_number ? [f.flight_number] : []),
				ab: seg[0]?.departure_airport?.time ?? '', an: seg.at(-1)?.arrival_airport?.time ?? '',
				umstiege: Math.max(0, seg.length - 1), dauerMin: offer.total_duration
			}];
		});
		return flugAngebote(angebote, 1);
	}
};

export interface FlughafenZiele {
	flughafen: string;
	ziele: { iata: string; name: string; fluegeProTag: number; airlines: string[] }[];
}
interface AeroRoute {
	destination?: { iata?: string; name?: string };
	averageDailyFlights?: number;
	operators?: { name?: string }[];
}
const aerodatabox: Modul = {
	beispiel: FLUG_BEISPIEL,
	async run(ctx, input) {
		const flughafen = input.von.iata;
		if (!flughafen) return flugOrtFehlt();
		const headers = {
			'X-RapidAPI-Key': (await ctx.secret()) ?? '', 'X-RapidAPI-Host': new URL(ctx.basis).host
		};
		const url = `${ctx.basis}/airports/iata/${flughafen}/stats/routes/daily`;
		const response = await ctx.get(url, { headers }) as { routes?: AeroRoute[] } | null;
		const ziele = (response?.routes ?? []).flatMap((route): FlughafenZiele['ziele'] => {
			const iata = route.destination?.iata;
			const durchschnitt = route.averageDailyFlights;
			if (!isIata(iata) || typeof durchschnitt !== 'number' || !Number.isFinite(durchschnitt) || durchschnitt < 0) return [];
			return [{
				iata, name: route.destination?.name ?? '', fluegeProTag: Math.round(durchschnitt * 10) / 10,
				airlines: (route.operators ?? []).flatMap(a => a.name ? [a.name] : []).slice(0, 5)
			}];
		}).sort((a, b) => a.iata.localeCompare(b.iata));
		const daten: FlughafenZiele = { flughafen, ziele };
		const kurz = `${flughafen}: ${ziele.length} Ziele im Flugplan der letzten 7 Tage`;
		return { daten, leer: !ziele.length, kurz };
	}
};

type RegioJetOrt = (typeof REGIOJET.orte)[number];
type RegioJetStadt = Pick<RegioJetOrt, 'id' | 'name'>;

function regiojetOrt(pos: Pos, art: string): RegioJetStadt | null {
	let distanz = EINST.regiojet_umkreis_km;
	let naechste: RegioJetStadt | null = null;
	for (const ort of REGIOJET.orte) {
		if (!ort.arten.includes(art)) continue;
		const km = haversine(pos, ort);
		if (km > distanz || (km === distanz && naechste)) continue;
		distanz = km;
		naechste = { id: ort.id, name: ort.name };
	}
	return naechste;
}

function regiojetStrecke(input: Eingabe) {
	if (input.verkehrsmittel === 'flug') return { grund: 'RegioJet kennt keine Flüge' };
	const art = input.verkehrsmittel === 'fernbus' ? 'BUS_STATION' : 'TRAIN_STATION';
	const umkreis = `(keine Haltestelle im Umkreis von ${EINST.regiojet_umkreis_km} km)`;
	const von = regiojetOrt(input.von, art);
	if (!von) return { grund: `RegioJet fährt den Start nicht an ${umkreis}` };
	const nach = regiojetOrt(input.nach, art);
	if (!nach) return { grund: `RegioJet fährt das Ziel nicht an ${umkreis}` };
	return { von, nach };
}

export interface RegioJetVerbindung {
	ab: string; an: string; preisAb: number; preisBis: number | null;
	umstiege: number | null; freiePlaetze: number | null; fahrzeuge: string[];
}
export interface RegioJetDaten {
	von: RegioJetStadt; nach: RegioJetStadt; abgefragtePersonen: 1; waehrung: 'EUR';
	verbindungen: RegioJetVerbindung[];
}
interface RegioJetAntwort {
	routes?: Array<{
		departureTime?: string; arrivalTime?: string; bookable?: boolean; vehicleTypes?: string[];
		priceFrom?: number; priceTo?: number; transfersCount?: number; freeSeatsCount?: number;
	}>;
}

const regiojet: Modul = {
	beispiel: {
		von: { lat: 50.0864, lon: 14.4412 }, nach: { lat: 48.1803, lon: 16.4058 },
		datum: '2026-12-28', verkehrsmittel: 'bahn'
	},
	async run(ctx, input) {
		const strecke = regiojetStrecke(input);
		if (!strecke.von) return { daten: null, leer: true, kurz: strecke.grund };
		const { von, nach } = strecke;
		const query = new URLSearchParams({
			fromLocationId: String(von.id), fromLocationType: 'CITY',
			toLocationId: String(nach.id), toLocationType: 'CITY',
			departureDate: input.datum, tariffs: 'REGULAR'
		});
		const headers = { 'X-Currency': 'EUR', 'X-Lang': 'de', Accept: 'application/json' };
		const raw = await ctx.get(`${ctx.basis}/routes/search/simple?${query}`, { headers }) as RegioJetAntwort | null;
		const verbindungen = (raw?.routes ?? []).flatMap((r): RegioJetVerbindung[] => {
			const { departureTime: ab, arrivalTime: an, priceFrom: preisAb, vehicleTypes: fahrzeuge } = r;
			if (!isoTime(ab) || !isoTime(an) || ab.slice(0, 10) !== input.datum || r.bookable === false) return [];
			if (typeof preisAb !== 'number' || !Number.isFinite(preisAb) || preisAb < 0 || !Array.isArray(fahrzeuge)) return [];
			const passt = input.verkehrsmittel === 'fernbus'
				? fahrzeuge.length > 0 && fahrzeuge.every(f => f === 'BUS')
				: fahrzeuge.includes('TRAIN');
			if (!passt) return [];
			return [{
				ab, an, preisAb, preisBis: r.priceTo ?? null, umstiege: r.transfersCount ?? null,
				freiePlaetze: r.freeSeatsCount ?? null, fahrzeuge
			}];
		}).sort((a, b) => Date.parse(a.ab) - Date.parse(b.ab)).slice(0, 20);
		const daten: RegioJetDaten = { von, nach, abgefragtePersonen: 1, waehrung: 'EUR', verbindungen };
		const route = `${von.name} → ${nach.name}`;
		if (!verbindungen.length) return { daten, leer: true, kurz: `keine buchbare Verbindung ${route} am ${shortDate(input.datum)}` };
		const abPreis = Math.min(...verbindungen.map(v => v.preisAb));
		const anzahl = `${verbindungen.length} ${verbindungen.length === 1 ? 'Verbindung' : 'Verbindungen'}`;
		return { daten, leer: false, kurz: `${anzahl} ${route}, ab ${decimal(abPreis)} € je Person` };
	}
};

export const MODULE: Record<string, Modul> = {
	transitous, formel, tarifregel, ezb_kurs, belege_historie, ors_strasse, duffel, serpapi_flights, aerodatabox, regiojet,
	pkw_modell: strassenModell('pkw'), reisebus_modell: strassenModell('reisebus')
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function runId(value: unknown): string {
	if (typeof value !== 'string' || !UUID.test(value)) throw new Fail('run muss eine gültige UUID sein.');
	return value.toLowerCase();
}

export async function startRun(env: Env, run?: unknown): Promise<string> {
	const id = run === undefined ? crypto.randomUUID() : runId(run);
	await env.store.prune(EINST.protokoll_tage);
	return id;
}

const utc = (env: Env) => env.now().toISOString();
const limits = (c: QCfg, s: Awaited<ReturnType<Env['store']['states']>>[string] | undefined, now: string) => ({
	minIntervalMs: c.abstand_ms, perDay: c.tageslimit, usedToday: s?.day === now.slice(0, 10) ? s.count : 0,
	perMonth: c.monatslimit, usedMonth: s?.month?.slice(0, 7) === now.slice(0, 7) ? s?.monthCount ?? 0 : 0
});
const capMessage = (c: QCfg, cents: number) => {
	const euro = (value: number) => (value / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
	return `${c.name}: Monatsdeckel erreicht (${euro(cents)} von ${euro(c.monatsdeckel_cent!)}).`;
};
const limitMessage = (c: QCfg, month: boolean) => `${c.name}: ${month ? 'Monatslimit' : 'Tageslimit'} erreicht.`;

/** Name im Tresor: Der Präfix trennt die Schlüssel der Werkzeuge von allen anderen Geheimnissen des Arbeitsbereichs. */
export const tresorName = (c: QCfg) => `REISE_${c.schluessel}`;
/** Der Tresor geht vor; die Umgebung der Function bleibt als Rückfall für lokale Läufe. */
async function schluessel(env: Env, c: QCfg): Promise<string | null> {
	if (!c.schluessel) return null;
	return (await env.store.keyGet?.(tresorName(c))) || (await env.secret(c.schluessel)) || null;
}

export async function statusSnapshot(env: Env, event?: string) {
	const [states, global, local, costs, keys] = await Promise.all([
		env.store.states(), env.store.switches(), event ? env.store.switches(event) : Promise.resolve<Record<string, boolean>>({}), env.store.monthCosts(),
		env.store.keyNames?.() ?? Promise.resolve<Record<string, string>>({})
	]);
	return { states, global, local, costs, keys };
}

export async function providerInfo(
	env: Env, id: string, event?: string, snapshot?: Awaited<ReturnType<typeof statusSnapshot>>, nurLokal = false
) {
	const c = Q[id], now = utc(env);
	const { states, global, local, costs, keys } = snapshot ?? await statusSnapshot(env, event);
	const state = states[id], globalSwitch = global[id] ?? null, override = local[id] ?? null;
	const enabled = override ?? globalSwitch ?? c.an;
	const required = !!c.schluessel;
	// Für die Anzeige reicht, dass ein Schlüssel da ist; der Wert wird hier nicht aus dem Tresor geholt.
	const updatedAt = required ? keys[tresorName(c)] ?? null : null;
	const source = updatedAt ? 'tresor' as const : required && (await env.secret(c.schluessel!)) ? 'umgebung' as const : null;
	const secret = source !== null;
	const limit = limits(c, state, now), monthCents = costs[id] ?? 0;
	let off: string | null = null;
	if (c.nur_auf_klick) off = 'läuft nur auf Klick über die KI-Anbindung der Shell';
	else if (!c.modul || (!MODULE[id] && c.lauf)) off = `${c.name}: noch kein Modul vorhanden.`;
	else if (state?.blockedAt) off = `${c.name} hat blockiert (${state.reason ?? 'ohne Angabe'}); das Modul ist abgeschaltet.`;
	else if (state?.pausedUntil && Date.parse(state.pausedUntil) > Date.parse(now)) {
		const time = new Intl.DateTimeFormat('de-DE', { timeZone: EINST.zeitzone_ziel, hour: '2-digit', minute: '2-digit' });
		off = `${c.name} bittet um Pause bis ${time.format(new Date(state.pausedUntil))}.`;
	} else if (!enabled) {
		const level = override !== null ? 'Projektwoche' : globalSwitch !== null ? 'Arbeitsbereich' : 'Voreinstellung';
		off = `${c.name} ist ausgeschaltet (${level}).`;
	} else if (required && !secret) off = `${c.name}: Schlüssel ${c.schluessel} ist nicht hinterlegt.`;
	else if (!nurLokal && c.basis && !env.contact) off = `${c.name}: Kontaktadresse für den User-Agent fehlt (REISE_CONTACT).`;
	else if (!nurLokal && limit.perDay !== null && limit.usedToday >= limit.perDay) off = limitMessage(c, false);
	else if (!nurLokal && limit.perMonth !== null && limit.usedMonth >= limit.perMonth) off = limitMessage(c, true);
	else if (!nurLokal && c.monatsdeckel_cent !== null && monthCents + c.kosten_cent_je_aufruf > c.monatsdeckel_cent) {
		off = capMessage(c, monthCents);
	}
	return { state, switch: globalSwitch, override, enabled, limit, cost: {
		perCallCents: c.kosten_cent_je_aufruf, monthCapCents: c.monatsdeckel_cent, monthCents
	}, key: { required, set: secret, source, updatedAt, url: c.schluessel_url ?? null, hint: c.schluessel_hinweis ?? null }, off };
}

class ToolStop extends Error {
	status: Abschluss;
	fallback: boolean;
	constructor(message: string, status: Abschluss = 'fehler', fallback = false) {
		super(message);
		this.status = status;
		this.fallback = fallback;
	}
}

const queues = new Map<string, Promise<unknown>>();
function queued<T>(id: string, fn: () => Promise<T>): Promise<T> {
	const next = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
	queues.set(id, next);
	return next.finally(() => { if (queues.get(id) === next) queues.delete(id); });
}

function normalized(input: Eingabe, id: string): Eingabe {
	if (id === 'ezb_kurs') return { von: { lat: 0, lon: 0 }, nach: { lat: 0, lon: 0 }, datum: input.datum, waehrung: input.waehrung };
	const pos = (p: Eingabe['von']) => ({ lat: Number(p.lat.toFixed(5)), lon: Number(p.lon.toFixed(5)) });
	if (isFlugWerkzeug(id)) {
		return {
			von: { ...pos(input.von), iata: flugIata(input.von) },
			nach: { ...pos(input.nach), iata: id === 'aerodatabox' ? undefined : flugIata(input.nach) },
			datum: input.datum, personen: input.personen
		};
	}
	if (id === 'ors_strasse') {
		return { von: pos(input.von), nach: pos(input.nach), datum: '2000-01-01', fahrzeug: input.fahrzeug ?? 'pkw' };
	}
	if (id === 'pkw_modell' || id === 'reisebus_modell') return { von: pos(input.von), nach: pos(input.nach), datum: input.datum };
	const mode = input.verkehrsmittel ?? 'bahn';
	if (id === 'regiojet') return { von: pos(input.von), nach: pos(input.nach), datum: input.datum, verkehrsmittel: mode };
	if (id === 'transitous') return {
		von: pos(input.von), nach: pos(input.nach), datum: input.datum, verkehrsmittel: mode,
		richtung: input.richtung ?? 'hin', zeit: input.zeit ?? '12:00', zeitzone: input.zeitzone ?? EINST.zeitzone_ziel
	};
	const land = input.von.land;
	const party = input.personen;
	return {
		von: { ...pos(input.von), ...(land ? { land } : {}) },
		nach: { ...pos(input.nach), ...(id === 'belege_historie' && input.nach.land ? { land: input.nach.land } : {}) }, datum: input.datum, verkehrsmittel: mode,
		...(party ? { personen: { erwachsene: party.erwachsene, jugendliche: party.jugendliche } }
			: id === 'belege_historie' ? {} : { personen: { erwachsene: 1, jugendliche: 0 } }),
		...(id !== 'formel' ? { richtung: input.richtung, zeit: input.zeit, zeitzone: input.zeitzone } : {}),
		...(id === 'tarifregel' && input.verbindung ? {
			verbindung: {
				ab: input.verbindung.ab, an: input.verbindung.an,
				abschnitte: input.verbindung.abschnitte.map((leg) => Object.fromEntries(legFields
					.filter((field) => leg[field] !== undefined).map((field) => [field, leg[field]])) as TarifAbschnitt)
			}
		} : {})
	};
}

function flugCache(input: Eingabe, id: FlugWerkzeug) {
	const ort = ({ iata, lat, lon }: WerkzeugOrt) => iata ? { iata } : { lat, lon };
	const von = ort(input.von);
	if (id === 'aerodatabox') return { von, nach: { lat: 0, lon: 0 }, datum: '2000-01-01' };
	return {
		von, nach: ort(input.nach), datum: input.datum,
		...(id === 'duffel' ? { personen: duffelPersonen(input) } : {})
	};
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (!record(value)) return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function redact(value: unknown, secrets: string[]): unknown {
	if (typeof value === 'string') return secrets.reduce((text, key) => text.split(key).join('[entfernt]'), value);
	if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
	if (!record(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name, secrets), redact(item, secrets)]));
}

function secretVariants(key: string | null): string[] {
	if (!key) return [];
	const form = new URLSearchParams({ key }).toString().slice(4);
	return [...new Set([key, encodeURIComponent(key), form])].sort((a, b) => b.length - a.length);
}

const clipped = (value: unknown) => {
	const json = JSON.stringify(value ?? null);
	return new TextEncoder().encode(json).length > 32768 ? { gekuerzt: true, zeichen: json.length } : value ?? null;
};
const retryMs = (response: Response, now: number) => {
	const value = response.headers.get('Retry-After');
	if (value && /^\d+$/.test(value)) return Number(value) * 1000;
	return value && Number.isFinite(Date.parse(value)) ? Math.max(0, Date.parse(value) - now) : 2000;
};

async function request(
	env: Env, id: string, basis: string, url: string | URL, init: RequestInit, beforeFetch: () => Promise<void>
): Promise<unknown> {
	const c = Q[id], target = new URL(url, basis);
	if (target.protocol !== 'https:' || target.origin !== new URL(basis).origin || target.username || target.password) {
		throw new ToolStop(`${c.name}: ungültige Werkzeugadresse.`);
	}
	const headers = new Headers(init.headers);
	headers.set('User-Agent', `${QUELLEN.projekt.name}/${QUELLEN.projekt.version} (${env.contact})`);
	if (!headers.has('Accept')) headers.set('Accept', 'application/json');
	for (let attempt = 0; ; attempt++) {
		await beforeFetch();
		let response: Response;
		try {
			response = await env.fetch(target.href, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(30000) });
		}
		catch (error) {
			const cause = error instanceof Error && error.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'kein Netz';
			throw new ToolStop(`${c.name} nicht erreichbar (${cause}).`, 'fehler', true);
		}
		if (c.schluessel && (response.status === 401 || response.status === 403)) {
			await response.body?.cancel();
			if (response.status === 401) throw new ToolStop(`${c.name}: Der Schlüssel wurde abgelehnt (HTTP 401).`);
			await env.store.pause(id, new Date(+env.now() + 3600000).toISOString());
			throw new ToolStop(`${c.name}: Zugriff abgelehnt (HTTP 403) – Schlüssel oder Kontingent prüfen.`, 'uebersprungen');
		}
		if (response.status === 204 && id === 'aerodatabox') return null;
		const json = response.headers.get('content-type')?.includes('json');
		if (response.status === 403 || response.status === 451 || (response.ok && !json && id !== 'ezb_kurs')) {
			const reason = response.ok ? 'Sperrseite statt Daten' : `HTTP ${response.status}`;
			await response.body?.cancel();
			await env.store.block(id, reason);
			throw new ToolStop(`${c.name} hat die Abfrage abgewiesen (${reason}). Das Modul ist jetzt abgeschaltet.`);
		}
		if (response.status === 429 || response.status >= 500) {
			const delay = retryMs(response, +env.now());
			await response.body?.cancel();
			if (attempt === 0 && delay <= EINST.wartezeit_max_s * 1000) {
				await env.sleep(Math.max(delay, c.abstand_ms));
				continue;
			}
			if (response.status === 429 || (attempt === 0 && delay > EINST.wartezeit_max_s * 1000)) {
				const until = new Date(+env.now() + Math.min(365 * 86400000, Math.max(delay, EINST.pause_min * 60000))).toISOString();
				await env.store.pause(id, until);
				const info = await providerInfo(env, id);
				throw new ToolStop(info.off ?? `${c.name} bittet um Pause.`, 'uebersprungen');
			}
			throw new ToolStop(`${c.name} meldet einen Fehler (HTTP ${response.status}).`, 'fehler', true);
		}
		if (!response.ok) {
			if (id === 'serpapi_flights' && json) {
				const data: unknown = await response.json().catch(() => null);
				if (record(data) && typeof data.error === 'string') return data;
			} else {
				await response.body?.cancel();
			}
			throw new ToolStop(`${c.name} meldet einen Fehler (HTTP ${response.status}).`);
		}
		if (id === 'ezb_kurs') {
			let body: string;
			try { body = await response.text(); }
			catch { throw new ToolStop(`${c.name}: Antwort nicht lesbar.`, 'fehler', true); }
			if (response.status === 200 && body.length === 0) return null;
			if (!json) {
				await env.store.block(id, 'Sperrseite statt Daten');
				throw new ToolStop(`${c.name} hat die Abfrage abgewiesen (Sperrseite statt Daten). Das Modul ist jetzt abgeschaltet.`);
			}
			try { return JSON.parse(body); }
			catch { throw new ToolStop(`${c.name}: Antwort nicht lesbar.`); }
		}
		try { return await response.json(); }
		catch { throw new ToolStop(`${c.name}: Antwort nicht lesbar.`); }
	}
}

async function execute(
	env: Env, id: string, input: unknown, lauf: Lauf, invoke: ((ctx: ModulCtx) => Promise<ModulResult>) | undefined, network: boolean
): Promise<Ergebnis> {
	const c = Q[id], started = +env.now();
	const keyValue = await schluessel(env, c);
	const secrets = secretVariants(keyValue);
	const log = (state: LogState, summary: string, cached: boolean, costCents = 0, final?: Ergebnis) =>
		env.store.log({
			run: lauf.run, event: lauf.event ?? null, group: lauf.group ?? null, provider: id, job: String(redact(lauf.job ?? c.name, secrets)).slice(0, 200),
			state, ms: Math.max(0, +env.now() - started), costCents, summary: String(redact(summary, secrets)).slice(0, 300), cached,
			...(final ? { input: clipped(redact(input, secrets)), output: clipped(final.daten) } : {})
		});
	await log('gestartet', 'gestartet', false);
	return queued(id, async () => {
		let cost = 0, lease: string | undefined, result: Ergebnis = {
			status: 'fehler', daten: null, quelle: c.name, stand: utc(env), kosten: 0, kurz: '', cache: false, veraltet: false
		};
		let hit: { response: unknown; at: string } | null = null;
		const cached = async (reason?: string) => {
			const saved = hit!.response as Omit<ModulResult, 'kosten'>;
			await log('cache', 'aus dem Zwischenspeicher', true);
			return { ...result, status: reason ? 'ok' as const : saved.leer ? 'leer' as const : 'ok' as const, daten: redact(saved.daten, secrets),
				stand: hit!.at, kurz: String(redact(saved.kurz, secrets)), cache: true, kosten: 0, veraltet: !!reason, ...(reason ? { grund: reason } : {}) };
		};
		try {
			const regiojetLokal = id === 'regiojet' && !network;
			const info = await providerInfo(env, id, lauf.event, undefined, regiojetLokal);
			if (info.off) throw new ToolStop(info.off, 'uebersprungen');
			if (!invoke) throw new ToolStop(`${c.name}: kein Einzelaufruf vorgesehen.`, 'uebersprungen');
			const basis = network ? (c.basis_env && env.base(c.basis_env)) || c.basis || '' : '';
			if (network && !/^https:\/\//i.test(basis)) throw new ToolStop(`${c.name}: Basis-URL muss HTTPS verwenden.`, 'uebersprungen');
			const cacheKey = (value: unknown) => hash(id + '|' + basis + '|' + JSON.stringify(canonical(value)));
			// Ältere Fahrplandaten enthalten den rohen Verkehrsmittel-Typ noch nicht.
			const versioned = id === 'transitous' && record(input) && Object.hasOwn(input, 'datum');
			const key = cacheKey(versioned ? { ...input, fahrplanVersion: 2 } : input);
			let legacy = false;
			if (c.cache_stunden && !lauf.fresh) {
				hit = await env.store.cacheGet(id, key);
				if (!hit && versioned) {
					hit = await env.store.cacheGet(id, cacheKey(input));
					legacy = !!hit;
				}
			}
			if (hit && !legacy && +env.now() - Date.parse(hit.at) < c.cache_stunden * 3600000) result = await cached();
			else if (network && env.offline) {
				if (!hit) throw new ToolStop('Lauf ohne Netz.', 'uebersprungen');
				result = await cached('Lauf ohne Netz.');
			} else {
				const ohneAbfrage = regiojetLokal || (!network && (id === 'ezb_kurs' || isFlugWerkzeug(id)));
				const mitLimit = c.tageslimit !== null || c.monatslimit !== null || c.kosten_cent_je_aufruf > 0;
				if (!ohneAbfrage && (network || mitLimit)) {
					const billing = { perCallCents: c.kosten_cent_je_aufruf, capCents: c.monatsdeckel_cent };
					let slot = await env.store.claim(id, c.abstand_ms, c.tageslimit, c.monatslimit, billing);
					for (let i = 0; slot.reason === 'busy' && i < 60; i++) {
						await env.sleep(slot.waitMs);
						slot = await env.store.claim(id, c.abstand_ms, c.tageslimit, c.monatslimit, billing);
					}
					if (!slot.ok) {
						const reason = slot.reason === 'busy' ? `${c.name}: Warteschlange ausgelastet.`
							: slot.reason === 'cap' ? capMessage(c, (await env.store.monthCosts())[id] ?? 0) : limitMessage(c, slot.reason === 'month');
						const off = slot.reason === 'off' ? (await providerInfo(env, id, lauf.event)).off : null;
						throw new ToolStop(off ?? reason, 'uebersprungen');
					}
					lease = slot.lease;
					if (slot.waitMs) await env.sleep(slot.waitMs);
				}
				cost = c.kosten_cent_je_aufruf;
				let lastAt: number | undefined;
				let pending: Promise<unknown> = Promise.resolve();
				const send = (url: string | URL, init: RequestInit) => {
					const next = pending.then(() => request(env, id, basis, url, init, async () => {
						const wait = lastAt === undefined ? 0 : lastAt + c.abstand_ms - +env.now();
						if (wait > 0) await env.sleep(wait);
						lastAt = +env.now();
					}));
					pending = next;
					return next;
				};
				const raw = await invoke({
					get: (url, options) => send(url, { headers: options?.headers }),
					post: (url, body, options) => {
						const headers = new Headers(options?.headers);
						headers.set('Content-Type', 'application/json');
						return send(url, { method: 'POST', headers, body: JSON.stringify(body) });
					},
					secret: async () => keyValue, basis, now: env.now,
					belegpreise: async () => {
						const [preise, schulen] = await Promise.all([env.store.list<Belegpreis>('belegpreis'), env.store.list<School>('school')]);
						return mitSchulen(preise, schulen);
					}
				});
				const data = { daten: redact(raw.daten, secrets), leer: raw.leer, kurz: String(redact(raw.kurz, secrets)).slice(0, 300) };
				if (typeof raw.kosten === 'number' && Number.isFinite(raw.kosten) && raw.kosten >= 0) cost = raw.kosten;
				if (c.cache_stunden) await env.store.cachePut(id, key, '', data);
				result = { ...result, status: data.leer ? 'leer' : 'ok', daten: data.daten, kurz: data.kurz, stand: utc(env), kosten: cost };
			}
		} catch (error) {
			const reason = error instanceof ToolStop ? String(redact(error.message, secrets)) : `${c.name}: Werkzeug fehlgeschlagen.`;
			if (error instanceof ToolStop && error.fallback && hit) result = await cached(`${reason} Stand aus dem Zwischenspeicher.`);
			else result = { ...result, status: error instanceof ToolStop ? error.status : 'fehler', kurz: reason, grund: reason, kosten: cost };
		} finally {
			try { await log(result.status, result.grund ?? result.kurz, result.cache, cost, result); }
			finally { if (lease) await env.store.release?.(id, lease); }
		}
		return result;
	});
}

export async function runTool(env: Env, id: string, input: Eingabe, lauf?: Lauf): Promise<Ergebnis> {
	if (!Object.hasOwn(Q, id)) throw new Fail('Werkzeug unbekannt.');
	const invalid = eingabeError(input);
	if (invalid) throw new Fail(invalid);
	if (id === 'ezb_kurs' && !input.waehrung) throw new Fail('Währung fehlt.');
	const args = normalized(input, id), mod = MODULE[id];
	const calculation = id === 'formel' || id === 'belege_historie' ? { ...args, von: input.von, nach: input.nach } : args;
	const run = lauf ?? { run: await startRun(env) };
	const flug = isFlugWerkzeug(id);
	const flugOrtOffen = flug && (!args.von.iata || (id !== 'aerodatabox' && !args.nach.iata));
	const regiojetOrtOffen = id === 'regiojet' && Boolean(regiojetStrecke(args).grund);
	const network = !!Q[id].basis && !flugOrtOffen && !regiojetOrtOffen
		&& !(id === 'transitous' && args.verkehrsmittel === 'flug') && !(id === 'ezb_kurs' && args.waehrung === 'EUR');
	const cacheInput = flug ? flugCache(args, id) : args;
	return execute(env, id, cacheInput, run, mod ? (ctx) => mod.run(ctx, calculation) : undefined, network);
}

export async function geocode(env: Env, text: string, type: 'STOP' | 'PLACE,ADDRESS', lauf?: Lauf): Promise<Ergebnis<Place[]>> {
	const run = lauf ?? { run: await startRun(env) };
	return await execute(env, 'transitous', { ort: text, art: type }, { ...run, job: 'Ortssuche' }, async (ctx) => {
		const daten = reduceGeocode(await ctx.get(geocodeUrl(text, type, ctx.basis)));
		return { daten, leer: !daten.length, kurz: daten.length ? `${daten.length} Ortsvorschläge` : 'kein Ort gefunden' };
	}, true) as Ergebnis<Place[]>;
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

export function planUrl(q: PlanReq, basis = Q.transitous.basis): string {
	const p = new URLSearchParams({
		fromPlace: q.from, toPlace: q.to, time: q.time, arriveBy: String(q.arriveBy), transitModes: TRANSIT[q.mode],
		searchWindow: String(EINST.suchfenster_stunden * 3600), minTransferTime: String(EINST.umstieg_min_min),
		detailedLegs: 'false', withFares: 'false', language: 'de'
	});
	return `${basis}/api/v6/plan?${p}`;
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
			fromTz: l.from?.tz, toTz: l.to?.tz, fromStop: l.from?.stopId, toStop: l.to?.stopId,
			product: typeof l.mode === 'string' ? l.mode.slice(0, 30) : undefined
		}))
	}));
}

export interface Place { type: string; name: string; id: string; lat: number; lon: number; country: string; area: string; modes: string[] }
function geocodeUrl(text: string, type: 'STOP' | 'PLACE,ADDRESS', basis?: string): string {
	return `${basis}/api/v1/geocode?${new URLSearchParams({ text, type, language: 'de' })}`;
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
