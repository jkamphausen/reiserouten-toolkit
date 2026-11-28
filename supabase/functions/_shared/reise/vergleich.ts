/**
 * Vergleich je Projektwoche (F17), Ampel (F18), Excel-Tabelle (F21) und Reisevorschlag (F20).
 * Alles aus festen Regeln und Vorlagen.
 */
import VORLAGEN from './config/vorlagen.json' with { type: 'json' };
import { bestPrice, type Event, type Group, type Option, type Price, type School } from './modell.ts';
import { comparisonDate, DIRS, EINST, expensiveTravelHint, flightRestriction, greenTravelHint, isGreen, MODES, PRICE_PRIORITY, type Dir, type Mode, type Status } from './rechnen.ts';
import type { Cell as XCell } from './tabelle.ts';

export const MODE_NAME: Record<Mode, string> = { bahn: 'Bahn', fernbus: 'Fernbus', flug: 'Flug' };
export const STATUS_NAME: Record<Status, string> = {
	schaetzung: 'Schätzung', abgefragt: 'abgefragt', hochgerechnet: 'hochgerechnet', beleg: 'aus Belegen', tarif: 'Tarifregel', ki: 'KI-Recherche', manuell: 'von Hand',
	nicht_veroeffentlicht: 'noch nicht veröffentlicht', nicht_verfuegbar: 'nicht verfügbar'
};
const WORST: readonly Status[] = PRICE_PRIORITY;

export interface Part {
	dir: Dir; option: string; minutes: number; transfers: number; price: Price | null; substitute: boolean; estimated: boolean;
	selected: boolean; violations: string[]; date: string; requestedDate: string;
}
export interface ModeCell { hidden?: boolean; total: number | null; status: Status | null; minutes: number | null; transfers: number | null; parts: Part[]; note: string | null; covered: boolean | null }
interface Chosen {
	modes: Record<Dir, Mode>; total: number | null; status: Status | null; green: boolean; budget: number | null; diff: number | null;
}
export interface Row {
	group: string; school: Pick<School, 'id' | 'name' | 'place' | 'country' | 'confirmed' | 'lat' | 'lon'>; persons: number; students: number; adults: number;
	km: number | null; band: string | null; budget: Group['budget']; warning: string | null;
	modes: Record<Mode, ModeCell>; cheapest: { mode: Mode; total: number } | null; recommended: { mode: Mode | 'gemischt'; total: number; budget: number } | null; diff: number | null;
	light: 'gruen' | 'gelb' | 'rot' | 'offen'; lightText: string;
	chosen: Chosen | null; greenTravelHint: string | null; expensive: boolean; expensiveHint: string | null;
}

/** Welche Option je Richtung und Verkehrsmittel zählt: die gewählte, sonst die beste nach Rang. */
export function pick(options: Option[], group: string, dir: Dir, mode: Mode): Option | null {
	const c = options.filter((o) => o.group === group && o.dir === dir && o.mode === mode);
	return c.find((o) => o.selected) ?? c.filter((o) => !o.stale && !o.violations?.length).sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))[0] ?? null;
}

function selectedJourney(group: Group, options: Option[]): Chosen | null {
	const hin = options.find((o) => o.group === group.id && o.dir === 'hin' && o.selected);
	const rueck = options.find((o) => o.group === group.id && o.dir === 'rueck' && o.selected);
	if (!hin || !rueck) return null;
	const prices = [bestPrice(hin), bestPrice(rueck)];
	const complete = prices.every((p): p is Price => p !== null);
	const total = complete ? prices.reduce((sum, p) => sum + p.total!, 0) : null;
	const status = complete ? WORST[Math.max(...prices.map((p) => WORST.indexOf(p.status)))] : null;
	const green = isGreen([hin, rueck]);
	const budget = (green ? group.budget?.green : group.budget?.nonGreen) ?? null;
	return { modes: { hin: hin.mode, rueck: rueck.mode }, total, status, green, budget,
		diff: total == null || budget == null ? null : budget - total };
}

function budgetKind(green: boolean) { return green ? 'Green Travel' : 'Non-Green Travel'; }

function recommendationName(row: Row): string {
	if (row.recommended?.mode === 'gemischt' && row.chosen) {
		return `gewählte Reise (${MODE_NAME[row.chosen.modes.hin]} hin, ${MODE_NAME[row.chosen.modes.rueck]} rück)`;
	}
	return row.recommended ? MODE_NAME[row.recommended.mode as Mode] : '';
}

export function compare(event: Event, schools: School[], groups: Group[], options: Option[]) {
	const rows: Row[] = groups.filter((g) => g.event === event.id).map((g) => {
		const s = schools.find((x) => x.id === g.school)!;
		const b = g.budget;
		const restricted = flightRestriction(event.programYear, s, event);
		const eligible = options.filter((o) => o.group === g.id && (!restricted || o.mode !== 'flug'));
		const budgetFor = (m: Mode) => (b ? (m === 'flug' ? b.nonGreen : b.green) : null);
		const modes = Object.fromEntries(MODES.map((m) => {
			if (m === 'flug' && restricted) {
				return [m, { hidden: true, total: null, status: null, minutes: null, transfers: null,
					parts: [], note: restricted, covered: null } satisfies ModeCell];
			}
			const parts = DIRS.map((dir) => pick(eligible, g.id, dir, m)).filter((o): o is Option => !!o)
				.map((o): Part => ({ dir: o.dir, option: o.id, minutes: o.minutes, transfers: o.transfers, price: bestPrice(o), substitute: o.substitute, estimated: o.estimated, selected: o.selected, violations: o.violations ?? [], date: o.date, requestedDate: o.requestedDate }));
			const both = parts.length === 2 && parts.every((p) => p.price);
			const total = both ? parts.reduce((sum, p) => sum + p.price!.total!, 0) : null;
			const status = both ? WORST[Math.max(...parts.map((p) => WORST.indexOf(p.price!.status)))] : null;
			const hin = parts.find((p) => p.dir === 'hin') ?? parts[0];
			const note = parts.length === 2 ? null : [...new Set([g.notes?.[`hin.${m}`], g.notes?.[`rueck.${m}`]].filter(Boolean))].join(' · ') || (parts.length ? 'nur eine Richtung gefunden' : 'noch nicht gesucht');
			const bud = budgetFor(m);
			return [m, { total, status, minutes: hin?.minutes ?? null, transfers: hin?.transfers ?? null, parts, note, covered: total == null || bud == null ? null : bud >= total } satisfies ModeCell];
		})) as Record<Mode, ModeCell>;
		const priced = MODES.filter((m) => modes[m].total != null).sort((a, c) => modes[a].total! - modes[c].total! || MODES.indexOf(a) - MODES.indexOf(c));
		const cheapest = priced.length ? { mode: priced[0], total: modes[priced[0]].total! } : null;
		// F18
		let light: Row['light'] = 'offen', lightText = 'Budget oder Preise fehlen noch';
		if (b && priced.length) {
			if (modes.bahn.covered) { light = 'gruen'; lightText = 'Budget deckt die Bahn'; }
			else if (modes.fernbus.covered || modes.flug.covered) { light = 'gelb'; lightText = `Budget deckt nur ${[modes.fernbus.covered && 'Fernbus', modes.flug.covered && 'Flug'].filter(Boolean).join(' und ')}`; }
			else { light = 'rot'; lightText = 'Budget deckt keine Option'; }
		}
		let recommended: Row['recommended'] = null;
		if (b && priced.length) {
			const mode = light === 'gruen' ? 'bahn' : light === 'gelb' ? (modes.fernbus.covered ? 'fernbus' : 'flug')
				: MODES.filter((m) => modes[m].total !== null).sort((a, c) =>
					(budgetFor(c)! - modes[c].total!) - (budgetFor(a)! - modes[a].total!))[0];
			recommended = { mode, total: modes[mode].total!, budget: budgetFor(mode)! };
		}
		const selected = selectedJourney(g, eligible);
		const chosen = selected && selected.modes.hin !== selected.modes.rueck ? selected : null;
		if (chosen) {
			if (chosen.total != null && chosen.budget != null) {
				recommended = { mode: 'gemischt', total: chosen.total, budget: chosen.budget };
				const covered = chosen.budget >= chosen.total;
				light = covered ? (chosen.green ? 'gruen' : 'gelb') : 'rot';
				lightText = covered ? `Budget deckt die gewählte Reise (${budgetKind(chosen.green)})` : 'Budget deckt die gewählte Reise nicht';
			} else {
				recommended = null;
				light = 'offen';
				lightText = 'Budget oder Preise der gewählten Reise fehlen noch';
			}
		}
		const diff = recommended ? recommended.budget - recommended.total : null;
		const expensiveHint = recommended ? expensiveTravelHint(event.programYear, recommended.budget, recommended.total) : null;
		return {
			group: g.id, school: { id: s.id, name: s.name, place: s.place, country: s.country, confirmed: s.confirmed, lat: s.lat, lon: s.lon },
			persons: g.students + g.adults, students: g.students, adults: g.adults,
			km: b?.km ?? null, band: b?.band ? `${b.band.fromKm}–${b.band.toKm ?? '…'} km` : b ? 'unter 10 km' : null, budget: b, warning: b?.warning ?? null,
			modes, cheapest, recommended, diff, light, lightText, chosen,
			greenTravelHint: b ? greenTravelHint(event.programYear) : null, expensive: !!expensiveHint, expensiveHint
		};
	}).sort((a, b) => a.school.name.localeCompare(b.school.name, 'de') || a.group.localeCompare(b.group));
	const withCheapest = rows.filter((r) => r.cheapest);
	const withRecommended = rows.filter((r) => r.recommended);
	return {
		event,
		sums: {
			schools: rows.length, persons: rows.reduce((s, r) => s + r.persons, 0),
			budgetGreen: rows.reduce((s, r) => s + (r.budget?.green ?? 0), 0), budgetNonGreen: rows.reduce((s, r) => s + (r.budget?.nonGreen ?? 0), 0),
			budgetMissing: rows.filter((r) => !r.budget).length,
			cheapest: withCheapest.reduce((s, r) => s + r.cheapest!.total, 0), cheapestMissing: rows.length - withCheapest.length,
			recommended: withRecommended.reduce((sum, r) => sum + r.recommended!.total, 0), recommendedMissing: rows.length - withRecommended.length
		},
		rows,
		attribution: 'Fahrplandaten: Transitous (transitous.org/sources) · © OpenStreetMap-Mitwirkende'
	};
}
export type Comparison = ReturnType<typeof compare>;

/** Je Projektwoche: Summe der empfohlenen Reisen gegen das dazu passende Budget (nur Schulen mit Preis). */
export function prognose(events: Event[], schools: School[], groups: Group[], options: Option[]) {
	return [...events].sort((a, b) => a.arrivalDate.localeCompare(b.arrivalDate) || a.name.localeCompare(b.name, 'de')).map((event) => {
		const { rows } = compare(event, schools, groups, options);
		const mit = rows.filter((r) => r.recommended);
		const ampel = { gruen: 0, gelb: 0, rot: 0, offen: 0 };
		for (const r of rows) ampel[r.light]++;
		const status: Partial<Record<Status, number>> = {};
		let stand: string | null = null;
		for (const r of mit) {
			const mode = r.recommended!.mode;
			const parts = mode === 'gemischt'
				? DIRS.map((dir) => r.modes[r.chosen!.modes[dir]].parts.find((p) => p.dir === dir))
				: r.modes[mode as Mode].parts;
			const s = mode === 'gemischt' ? r.chosen!.status : r.modes[mode as Mode].status;
			if (s) status[s] = (status[s] ?? 0) + 1;
			for (const part of parts) if (part?.price && (!stand || part.price.at > stand)) stand = part.price.at;
		}
		const summe = mit.length ? mit.reduce((sum, r) => sum + r.recommended!.total, 0) : null;
		const budget = mit.length ? mit.reduce((sum, r) => sum + r.recommended!.budget, 0) : null;
		return {
			event: { id: event.id, name: event.name, place: event.place, arrivalDate: event.arrivalDate, departureDate: event.departureDate, programYear: event.programYear },
			jahr: Number(event.arrivalDate.slice(0, 4)), schulen: rows.length, personen: rows.reduce((sum, r) => sum + r.persons, 0),
			mitPrognose: mit.length, prognose: summe, budget, differenz: summe == null ? null : budget! - summe,
			anteil: summe == null || !budget ? null : summe / budget, ampel, status, stand
		};
	});
}

// ---------- Text ----------
export const fmtDur = (min: number) => `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
export const fmtDate = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
export function fmtStamp(iso: string, tz = EINST.zeitzone_ziel) {
	return new Intl.DateTimeFormat('de-DE', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)).replace(',', '');
}
const clock = (iso: string | null, tz?: string) => (iso ? new Intl.DateTimeFormat('de-DE', { timeZone: tz || EINST.zeitzone_ziel, hour: '2-digit', minute: '2-digit' }).format(new Date(iso)) : '–');
const dayClock = (iso: string | null, tz?: string) => (iso ? new Intl.DateTimeFormat('de-DE', { timeZone: tz || EINST.zeitzone_ziel, weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)).replace(',', '') : '–');
/** Betrag nie ohne Quelle, Stand und Status. */
export function fmtPrice(p: Price | null) {
	if (!p) return 'kein Preis';
	const what = p.total == null ? STATUS_NAME[p.status] : `${p.total.toLocaleString('de-DE')} € gesamt (${p.perPerson!.toLocaleString('de-DE')} € pro Person), ${STATUS_NAME[p.status]}`;
	return `${what} · Quelle: ${p.source} · Stand ${fmtStamp(p.at)}${p.note ? ` · ${p.note}` : ''}`;
}
const fill = (t: string, v: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));

// ---------- F21 Tabelle für Excel ----------
export function exportTable(c: Comparison): XCell[][] {
	const head: XCell[] = ['Schule', 'Ort', 'Land', 'Personen', 'Luftlinie km', 'Band', 'Budget Green Travel €', 'Budget Non-Green Travel €', 'Budget Quelle', 'Budget Stand'];
	for (const m of MODES) head.push(...['Dauer hin', 'Umstiege hin', 'Dauer rück', 'Umstiege rück', 'Preis gesamt €', 'Status', 'Quelle', 'Stand'].map((x) => `${MODE_NAME[m]} ${x}`), `${MODE_NAME[m]} Hinweis`);
	head.push('Günstigste Option', 'Empfohlene Option', 'Differenz Budget − empfohlene €', 'Ampel', 'Warnung', 'Hinweise');
	const rows: XCell[][] = [head];
	for (const r of c.rows) {
		const row: XCell[] = [r.school.name, r.school.place, r.school.country, r.persons, r.km, r.band, r.budget?.green ?? null, r.budget?.nonGreen ?? null, r.budget?.source ?? null, r.budget ? fmtStamp(r.budget.at) : null];
		for (const m of MODES) {
			const x = r.modes[m], hin = x.parts.find((p) => p.dir === 'hin'), rueck = x.parts.find((p) => p.dir === 'rueck');
			const uniq = (f: (p: Price) => string) => [...new Set(x.parts.filter((p) => p.price).map((p) => f(p.price!)))].join(' / ');
			const flags = [x.note, ...x.parts.filter((p) => p.substitute).map((p) => comparisonDate(p.date, p.requestedDate)),
				...x.parts.flatMap((p) => p.violations), x.parts.some((p) => p.estimated) ? 'Abschätzung, keine echte Verbindung' : null]
				.filter(Boolean).join('; ');
			row.push(hin ? fmtDur(hin.minutes) : null, hin?.transfers ?? null, rueck ? fmtDur(rueck.minutes) : null, rueck?.transfers ?? null,
				x.total, x.status ? STATUS_NAME[x.status] : null, x.total == null ? null : uniq((p) => p.source), x.total == null ? null : uniq((p) => fmtStamp(p.at)), flags || null);
		}
		const chosenPrices = r.recommended?.mode === 'gemischt' && r.chosen ? DIRS.map((dir) => {
			const price = r.modes[r.chosen!.modes[dir]].parts.find((part) => part.dir === dir)?.price;
			return `${dir === 'hin' ? 'Hinreise' : 'Rückreise'}: ${fmtPrice(price ?? null)}`;
		}) : [];
		const hints = [r.greenTravelHint, r.expensiveHint, ...chosenPrices].filter(Boolean).join('; ');
		row.push(r.cheapest ? MODE_NAME[r.cheapest.mode] : null, recommendationName(r) || null, r.diff, r.lightText, r.warning, hints || null);
		rows.push(row);
	}
	rows.push([], ['Summe', null, null, c.sums.persons, null, null, c.sums.budgetGreen, c.sums.budgetNonGreen], ['Summe der günstigsten Optionen €', c.sums.cheapest, c.sums.cheapestMissing ? `ohne ${c.sums.cheapestMissing} Schule(n) ohne Preis` : null],
		['Summe der empfohlenen Optionen €', c.sums.recommended, c.sums.recommendedMissing ? `ohne ${c.sums.recommendedMissing} Schule(n) ohne Empfehlung` : null],
		[`${c.event.name}, ${c.event.place}, ${fmtDate(c.event.arrivalDate)} bis ${fmtDate(c.event.departureDate)}`], [c.attribution], ['Alle Preise sind Vergleichswerte. Jeder Betrag steht mit Quelle, Stand und Status.']);
	return rows;
}

// ---------- F20 Reisevorschlag ----------
export function proposal(event: Event, school: School, group: Group, options: Option[]): string {
	const V = VORLAGEN.reisevorschlag, persons = group.students + group.adults;
	const eligible = flightRestriction(event.programYear, school, event) ? options.filter((o) => o.mode !== 'flug') : options;
	let text = fill(V.kopf, { schule: school.name, ort: school.place, land: school.country, woche: event.name, zielort: event.place, anreise: fmtDate(event.arrivalDate), abreise: fmtDate(event.departureDate), personen: persons, schueler: group.students, begleitungen: group.adults });
	for (const dir of DIRS) {
		const mine = eligible.filter((o) => o.group === group.id && o.dir === dir);
		const chosen = mine.find((o) => o.selected), o = chosen ?? pick(eligible, group.id, dir, 'bahn') ?? pick(eligible, group.id, dir, 'fernbus') ?? pick(eligible, group.id, dir, 'flug');
		const richtung = dir === 'hin' ? 'Hinreise' : 'Rückreise';
		if (!o) { text += fill(V.ohne, { richtung }); continue; }
		const first = o.legs[0], last = o.legs[o.legs.length - 1];
		const hints = [
			chosen ? null : 'Hinweis: Diese Verbindung ist noch nicht als Vorschlag gewählt (automatisch die beste nach Dauer und Umstiegen).',
			o.estimated ? 'Hinweis: Abschätzung ohne Flugplandaten; Zeiten und Verbindung bitte in der Flugsuche prüfen.' : null,
			o.dayNote ? `Hinweis: ${o.dayNote}` : o.needsExtraDay ? 'Hinweis: Diese Verbindung braucht einen zusätzlichen Reisetag.' : null,
			...(o.violations ?? []).map((text) => `Nicht machbar: ${text}`),
			o.source.note ? `Hinweis: ${o.source.note}` : null,
			...o.hints.map((h) => `${h.text}: ${h.url}`)
		].filter(Boolean).map((h) => h + '\n').join('');
		text += fill(V.richtung, {
			richtung, datum: fmtDate(o.requestedDate),
			ersatz: o.substitute ? ` (${comparisonDate(o.date, o.requestedDate)})` : '',
			verkehrsmittel: MODE_NAME[o.mode], ab: o.dep ? dayClock(o.dep, first?.fromTz) : 'offen', an: o.arr ? dayClock(o.arr, last?.toTz) : 'offen',
			dauer: (o.estimated ? 'etwa ' : '') + fmtDur(o.minutes) + (o.mode === 'flug' ? ' Tür zu Tür' : ''), umstiege: o.estimated ? 'Umstiege offen' : o.transfers === 0 ? 'ohne Umstieg' : `${o.transfers} Umstieg${o.transfers > 1 ? 'e' : ''}`,
			strecken: o.legs.map((l) => (l.dep ? fill(V.strecke, { ab: clock(l.dep, l.fromTz), von: l.from, an: clock(l.arr, l.toTz), nach: l.to, linie: [l.line, l.agency].filter(Boolean).join(', ') })
				: `  etwa ${fmtDur(l.minutes ?? 0)}: ${l.from} → ${l.to} · ${l.line}`)).join('\n'),
			preis: fmtPrice(bestPrice(o)), link: o.links.map((l) => `${l.label}: ${l.url}`).join('\n        ') || 'kein Link', hinweise: hints
		});
		text += `Quelle der Verbindung: ${o.source.name}, Stand ${fmtStamp(o.source.at)}\n`;
	}
	const b = group.budget;
	const classification = selectedJourney(group, eligible);
	const summary = compare(event, [school], [group], eligible).rows[0];
	const budgetSource = b ? `${b.source}; ${b.km.toLocaleString('de-DE')} km Luftlinie; Stand ${fmtStamp(b.at)}` : '';
	const notes: string[] = [];
	if (classification) {
		const why = budgetKind(classification.green);
		notes.push(classification.budget == null ? `Die gewählte Reise gilt als ${why}. Das Budget ist noch nicht berechnet.`
			: fill(V.gewaehlte_reise, { art: why, betrag: classification.budget.toLocaleString('de-DE'), quelle: budgetSource }));
	}
	if (summary?.greenTravelHint) notes.push(summary.greenTravelHint);
	if (summary?.expensiveHint) notes.push(summary.expensiveHint);
	const details = notes.length ? notes.join('\n') + '\n' : '';
	if (!b) return text + '\nErasmus-Budget: noch nicht berechnet.\n' + details;
	return text + fill(V.fuss, {
		budget_gruen: b.green.toLocaleString('de-DE'), budget_nicht_gruen: b.nonGreen.toLocaleString('de-DE'),
		budget_quelle: budgetSource, erasmus_hinweise: details
	});
}
