/** Belegdateien prüfen und Belegpreise auswerten. Die Funktionen benötigen weder Netz noch Speicher. */
import { BELEG_XLSX, belegDatum, mitStandard, type Beleg, type BelegMedia, type BelegMode, type Belegpreis, type Event, type School } from './modell.ts';
import { bandFor, EINST, ERASMUS, estimate, haversine, MODES, type Pos } from './rechnen.ts';

/** Signaturen aus den Bytes lesen. Dateiname und HTTP-Medientyp sind hierfür ohne Bedeutung. */
export function belegDateiMedia(art: Beleg['art'], bytes: Uint8Array): BelegMedia | null {
	const head = String.fromCharCode(...bytes.subarray(0, 12));
	if (art === 'pdf') return head.startsWith('%PDF-') ? 'application/pdf' : null;
	if (art === 'bild') {
		if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
		if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
		if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
		if (bytes.length >= 12 && head.slice(4, 8) === 'ftyp') return 'image/heic';
		return null;
	}
	if (art === 'excel' && head.startsWith('PK')) return BELEG_XLSX;
	if ((art !== 'excel' && art !== 'email') || bytes.includes(0)) return null;
	if (art === 'email') return 'message/rfc822';
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return 'text/csv';
	} catch {
		return null;
	}
}

const DAY = 86400000;
const cents = (value: number) => Math.round(value * 100) / 100;
const number = (value: number) => value.toLocaleString('de-DE', { maximumFractionDigits: 2 });
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY;

export function normOrt(text: string): string {
	// Ł hat in Unicode keine zerlegte Form.
	return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l')
		.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

type SchulMerkmale = { id?: string; name?: string; ort?: string; land?: string };
type SchulTreffer<T> = { school: T; grund: string; konfidenz: number } | { school: null; grund: string };
const enthaeltOrt = (text: string, teil: string) => !!teil && ` ${text} `.includes(` ${teil} `);

export function findeSchule<T extends Pick<School, 'id' | 'name' | 'place' | 'country'>>(
	schools: readonly T[], { id, name, ort, land }: SchulMerkmale
): SchulTreffer<T> {
	const ortNorm = normOrt(ort ?? ''), nameNorm = normOrt(name ?? '');
	const stufen: (() => SchulTreffer<T> | undefined)[] = [
		() => {
			const school = id && schools.find(s => s.id === id);
			if (school) return { school, grund: 'Schulkennung', konfidenz: 1 };
		},
		() => {
			if (!ortNorm) return;
			const amOrt = schools.filter(s => normOrt(s.place) === ortNorm && (!land || s.country === land.toUpperCase()));
			if (!amOrt.length) return;
			const passende = amOrt.length === 1 || !nameNorm ? amOrt : amOrt.filter(s => {
				const n = normOrt(s.name);
				return enthaeltOrt(n, nameNorm) || enthaeltOrt(nameNorm, n);
			});
			if (passende.length !== 1) return { school: null, grund: `mehrere Schulen in ${ort}` };
			const school = passende[0];
			return { school, grund: `Ort der Gruppe: ${school.place}, ${school.country}`, konfidenz: 0.9 };
		},
		() => {
			if (!nameNorm) return;
			const teiltreffer = (a: string, b: string) => (b.match(/\p{L}/gu)?.length ?? 0) >= 5 && a.includes(b);
			const matches = schools.filter(s => {
				if (land && s.country !== land.toUpperCase()) return false;
				const n = normOrt(s.name);
				return n === nameNorm || teiltreffer(n, nameNorm) || teiltreffer(nameNorm, n);
			});
			if (matches.length > 1) return { school: null, grund: 'Schulname mehrdeutig' };
			if (matches[0]) return { school: matches[0], grund: 'Schulname', konfidenz: 0.7 };
		}
	];
	for (const stufe of stufen) {
		const result = stufe();
		if (result) return result;
	}
	return { school: null, grund: ortNorm ? `keine Schule in ${ort}` : 'keine passende Schule' };
}

const PROJEKTWOERTER = new Set(['schulbrucke', 'schulbruecke', 'schulbrucken', 'schulbruecken', 'projektwoche',
	'projekt', 'woche', 'begegnung', 'schulgruppe', 'gruppe', 'international']);

export function findeZiel(events: readonly Pick<Event, 'id' | 'name' | 'place' | 'lat' | 'lon' | 'arrivalDate'>[],
	{ projekt, ziel, anreisetag }: { projekt?: string; ziel?: string; anreisetag?: string }) {
	const text = normOrt(`${projekt ?? ''} ${ziel ?? ''}`);
	if (!text) return null;
	const matches = events.filter(e => enthaeltOrt(text, normOrt(e.place))
		|| normOrt(e.name).split(' ').some(wort => /^\p{L}{4,}$/u.test(wort) && !PROJEKTWOERTER.has(wort) && enthaeltOrt(text, wort)));
	if (!matches.length) return null;
	const datum = belegDatum(anreisetag) ? anreisetag : null;
	const zeitnah = datum ? matches.map(e => ({ e, abstand: Math.abs(days(datum, e.arrivalDate)) }))
		.filter(item => item.abstand <= 7).sort((a, b) => a.abstand - b.abstand)[0]?.e : undefined;
	const e = zeitnah ?? matches[0];
	return { event: zeitnah?.id ?? null, ziel: { name: e.place, lat: e.lat, lon: e.lon },
		grund: zeitnah ? `Projektwoche: ${e.name}` : `Ort wie Projektwoche ${e.name}, anderes Jahr`, konfidenz: zeitnah ? 0.9 : 0.8 };
}

export function belegpreisVollstaendig(fare: Pick<Belegpreis, 'school' | 'ziel' | 'betragEur' | 'proPersonEur' | 'km'>): boolean {
	return !!fare.school && !!fare.ziel && fare.betragEur != null && fare.proPersonEur != null && fare.km != null;
}

export function rechneBelegpreis(fare: Belegpreis, ctx: {
	school: { lat: number | null; lon: number | null } | null; ziel: Belegpreis['ziel']; kurs: number | null
}): Belegpreis {
	const { school, ziel, kurs } = ctx;
	const betragEur = fare.waehrung === 'EUR' ? fare.betrag : kurs && kurs > 0 ? fare.betrag / kurs : null;
	const persons = fare.jugendliche + fare.erwachsene;
	return {
		...fare, ziel, kurs, betragEur,
		proPersonEur: betragEur == null || !persons ? null : cents(betragEur / persons / (fare.dir === 'beide' ? 2 : 1)),
		km: ziel && school?.lat != null && school.lon != null ? haversine({ lat: school.lat, lon: school.lon }, ziel) : null,
		vorlaufTage: fare.buchungsdatum ? days(fare.buchungsdatum, fare.reisedatum) : null
	};
}

export function pruefeBelegpreis(fare: Belegpreis, ctx: { beleg: Beleg; alleDesBelegs: readonly Belegpreis[] }): string[] {
	const { beleg, alleDesBelegs } = ctx, notes: string[] = [];
	if (fare.buchungsdatum && fare.reisedatum < fare.buchungsdatum) notes.push('Reisedatum liegt vor dem Buchungsdatum');
	if (beleg.summe != null && beleg.waehrung && alleDesBelegs.length && alleDesBelegs.every((p) => p.waehrung === beleg.waehrung)) {
		const sum = alleDesBelegs.reduce((total, p) => total + p.betrag, 0);
		if (Math.abs(sum - beleg.summe) > 0.01 + 1e-9) {
			notes.push(`Teilbeträge (${number(sum)} ${beleg.waehrung}) ergeben nicht die Summe des Belegs (${number(beleg.summe)} ${beleg.waehrung})`);
		}
	}
	if (fare.km && fare.proPersonEur != null) {
		const rate = fare.proPersonEur / fare.km;
		if (rate < EINST.beleg_preis_je_km_min || rate > EINST.beleg_preis_je_km_max) {
			notes.push(`Preis je km außerhalb des üblichen Bereichs (${number(rate)} €/km)`);
		}
	}
	if (fare.waehrung !== 'EUR' && !fare.kurs && fare.zaehlt !== false) notes.push('Kurs fehlt');
	if (fare.zaehlt !== false && (fare.besonderheit === 'mehrere_startorte' || fare.besonderheit === 'sonstiges')) {
		const text = fare.besonderheitText || (fare.besonderheit === 'mehrere_startorte' ? 'mehrere Startorte' : 'sonstiges');
		notes.push(`Besonderheit (${text}): prüfen, ob der Preis in die Auswertung gehört`);
	}
	for (const [key, field] of Object.entries(fare.felder)) {
		if (field.konfidenz < EINST.beleg_konfidenz_min) notes.push(`Feld ${key} unter der Konfidenzschwelle (${number(field.konfidenz)})`);
	}
	return notes;
}

export type StatistikPreis = Belegpreis & { schule?: Pos & { land: string } };
export interface StatistikAnfrage { von: Pos; nach: Pos; land?: string; mode: BelegMode; km?: number }
interface Quartile { median: number; p25: number; p75: number }

function quantile(sorted: number[], q: number): number {
	const index = (sorted.length - 1) * q, lo = Math.floor(index), hi = Math.ceil(index);
	return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

function quartile(sorted: number[]): Quartile {
	return { median: quantile(sorted, 0.5), p25: quantile(sorted, 0.25), p75: quantile(sorted, 0.75) };
}

function auswerten(fares: StatistikPreis[], value: (fare: StatistikPreis) => number) {
	if (!fares.length) return null;
	const series = fares.map((fare) => ({ fare, value: value(fare) })).sort((a, b) => a.value - b.value);
	const { p25, p75 } = quartile(series.map((p) => p.value)), gap = (p75 - p25) * EINST.beleg_ausreisser_iqr;
	const clean = series.filter((p) => p.value >= p25 - gap && p.value <= p75 + gap);
	return {
		...quartile(clean.map((p) => p.value)), anzahl: clean.length,
		aeltestesJahr: Math.min(...clean.map((p) => Number(p.fare.reisedatum.slice(0, 4)))),
		ausreisser: series.filter((p) => !clean.includes(p)).map((p) => p.fare.id).sort()
	};
}

const eligible = (fare: StatistikPreis) => fare.zaehlt !== false && fare.geprueft && fare.proPersonEur != null && fare.km != null && !!fare.schule && !!fare.ziel;
const close = (a: Pos, b: Pos) => haversine(a, b) <= EINST.beleg_relation_km;
const sameRoute = (fare: StatistikPreis, from: Pos, to: Pos) =>
	(close(fare.schule!, from) && close(fare.ziel!, to)) || (close(fare.schule!, to) && close(fare.ziel!, from));
const rate = (fare: StatistikPreis) => fare.proPersonEur! / fare.km!;

function samples(fares: readonly StatistikPreis[], request: StatistikAnfrage) {
	const list = fares.filter((f) => eligible(f) && f.mode === request.mode);
	return {
		relation: list.filter((f) => sameRoute(f, request.von, request.nach)),
		land: request.land ? list.filter((f) => f.schule!.land === request.land && f.km! > 0) : []
	};
}

export function belegAnzahl(fares: readonly StatistikPreis[], request: StatistikAnfrage): number {
	const list = samples(fares, request);
	return Math.max(list.relation.length, list.land.length);
}

const rounded = (q: Quartile, scale = 1) => ({ median: cents(q.median * scale), p25: cents(q.p25 * scale), p75: cents(q.p75 * scale) });
export function belegStatistik(fares: readonly StatistikPreis[], request: StatistikAnfrage) {
	const { relation, land } = samples(fares, request);
	if (relation.length >= EINST.beleg_min_anzahl) {
		const stats = auswerten(relation, (fare) => fare.proPersonEur!)!;
		return { ebene: 'relation' as const, ...stats, ...rounded(stats) };
	}
	if (land.length < EINST.beleg_min_anzahl) return null;
	const stats = auswerten(land, rate)!;
	return { ebene: 'land' as const, ...stats, ...rounded(stats, request.km ?? haversine(request.von, request.nach)), satzJeKm: stats.median };
}

export function mitSchulen(fares: readonly Belegpreis[], schools: readonly School[], vorlaeufig = false): StatistikPreis[] {
	const map = new Map(schools.map((s) => [s.id, s]));
	return fares.flatMap((fare) => {
		const school = fare.school ? map.get(fare.school) : undefined;
		if (fare.zaehlt === false || (!fare.geprueft && !vorlaeufig) || school?.lat == null || school.lon == null) return [];
		return [{ ...mitStandard('belegpreis', fare), schule: { lat: school.lat, lon: school.lon, land: school.country } }];
	});
}

function auswertungspreise(fares: readonly Belegpreis[], schools: readonly School[], vorlaeufig: boolean) {
	return mitSchulen(fares, schools, vorlaeufig).filter(belegpreisVollstaendig).sort((a, b) => a.id.localeCompare(b.id));
}

function nachLandUndModus(fares: StatistikPreis[]) {
	const groups = new Map<string, StatistikPreis[]>();
	for (const fare of fares) {
		if (fare.km! <= 0) continue;
		const key = fare.schule!.land + ':' + fare.mode;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key)!.push(fare);
	}
	return [...groups.values()];
}

export function belegPunkte(fares: readonly Belegpreis[], schools: readonly School[], { vorlaeufig = false } = {}) {
	const jahr = 2027, cfg = ERASMUS[jahr];
	const checked = auswertungspreise(fares, schools, vorlaeufig);
	const ausreisser = new Set(nachLandUndModus(checked).flatMap(items => auswerten(items, rate)!.ausreisser));
	const punkte = checked.map(fare => {
		const km = fare.km!, preis = fare.proPersonEur!;
		const { band } = bandFor(km, jahr);
		const budget = band ? (fare.mode === 'flug' ? band.nicht_gruen : band.gruen) / 2 : null;
		return {
			id: fare.id, beleg: fare.beleg, school: fare.school, land: fare.schule!.land, ziel: fare.ziel!.name,
			mode: fare.mode, km, preis, satz: km > 0 ? rate(fare) : null,
			jahr: Number(fare.reisedatum.slice(0, 4)), reisedatum: fare.reisedatum, geprueft: fare.geprueft,
			ausreisser: ausreisser.has(fare.id), budget, anteil: budget === null ? null : preis / budget, route: fare.route
		};
	});
	const saetze = punkte.flatMap(p => p.satz === null ? [] : [p.satz]).sort((a, b) => a - b);
	const jahre = punkte.map(p => p.jahr).sort((a, b) => a - b);
	return {
		punkte,
		budget: { jahr, quelle: cfg.quelle, stufen: cfg.baender.map(b => ({
			vonKm: b.ab_km, bisKm: b.bis_km, green: b.gruen, nonGreen: b.nicht_gruen
		})) },
		kennzahlen: {
			preise: punkte.length, belege: new Set(punkte.map(p => p.beleg)).size,
			medianSatz: saetze.length ? quantile(saetze, 0.5) : null,
			ueberBudget: punkte.filter(p => p.anteil !== null && p.anteil > 1).length,
			mitBudget: punkte.filter(p => p.budget !== null).length,
			jahre: [jahre[0] ?? null, jahre.at(-1) ?? null]
		}
	};
}

export function belegAuswertung(fares: readonly Belegpreis[], schools: readonly School[], vorlaeufig = false) {
	const checked = auswertungspreise(fares, schools, vorlaeufig);
	const ausreisser = new Set<string>();
	const relations: { first: StatistikPreis; items: StatistikPreis[] }[] = [];
	for (const f of checked) {
		const cluster = relations.find((r) => r.first.mode === f.mode && sameRoute(f, r.first.schule!, r.first.ziel!));
		if (cluster) cluster.items.push(f); else relations.push({ first: f, items: [f] });
	}
	const relationen = relations.map(({ first, items }) => {
		const stats = auswerten(items, (f) => f.proPersonEur!)!;
		stats.ausreisser.forEach((id) => ausreisser.add(id));
		return {
			school: first.school, ziel: first.ziel!.name, von: first.von, nach: first.nach, land: first.schule!.land,
			mode: first.mode, ...stats, ...rounded(stats),
			routen: [...new Set(items.map(f => f.route.trim()).filter(Boolean))].slice(0, 5)
		};
	});
	const laender = nachLandUndModus(checked).map((items) => {
		const { mode, schule } = items[0], land = schule!.land;
		const { median, p25, p75, anzahl, aeltestesJahr, ausreisser: outliers } = auswerten(items, rate)!;
		outliers.forEach((id) => ausreisser.add(id));
		const vergleichKm = 500;
		const formelSatzJeKm = MODES.includes(mode as typeof MODES[number]) ? estimate(mode as typeof MODES[number], vergleichKm, land, 1).perPerson / vergleichKm : null;
		return { land, mode, anzahl, satzJeKm: { median, p25, p75 }, formelSatzJeKm, aeltestesJahr };
	});
	const bounds = EINST.beleg_vorlaufklassen;
	const ranges = bounds.map((limit, i) => ({ low: i ? bounds[i - 1] + 1 : 0, high: limit }));
	const vorlaufGroups = [
		...ranges.map(({ low, high }) => ({ klasse: `${low}–${high}`, match: (n: number | null) => n != null && n >= low && n <= high })),
		{ klasse: `über ${bounds.at(-1)}`, match: (n: number | null) => n != null && n > bounds.at(-1)! },
		{ klasse: 'ohne Buchungsdatum', match: (n: number | null) => n === null }
	];
	const vorlauf = vorlaufGroups.map(({ klasse, match }) => {
		const items = checked.filter((f) => f.km! > 0 && match(f.vorlaufTage));
		const stats = auswerten(items, rate);
		stats?.ausreisser.forEach((id) => ausreisser.add(id));
		return { klasse, anzahl: stats?.anzahl ?? 0, medianJeKm: stats?.median ?? null };
	});
	return { relationen, laender, vorlauf, ausreisser: [...ausreisser].sort(),
		ungeprueftEnthalten: checked.filter(f => !f.geprueft).length };
}

export function dublette(fares: readonly Belegpreis[], neu: Belegpreis): Belegpreis | null {
	return neu.buchungHash ? fares.find((fare) => fare.id !== neu.id && fare.buchungHash === neu.buchungHash
		&& fare.betrag === neu.betrag && fare.reisedatum === neu.reisedatum) ?? null : null;
}

export function loeschfrist(event: Pick<Event, 'schlusszahlung' | 'zuschussBis60000'>): string | null {
	if (!belegDatum(event.schlusszahlung)) return null;
	const [year, month, day] = event.schlusszahlung.split('-').map(Number);
	const target = year + (event.zuschussBis60000 ? 3 : 5);
	const last = new Date(Date.UTC(target, month, 0)).getUTCDate();
	return `${String(target).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}
