/** Nahverkehrstarife aus einer versionierten Preistabelle berechnen. */
import TABELLE from './config/tarife_nahverkehr.json' with { type: 'json' };
import { addDays, isDate, localDay, zonedToUtc } from './rechnen.ts';

export interface TarifAbschnitt {
	produkt?: string;
	vonHalt?: string;
	nachHalt?: string;
	zeitzone?: string;
}
export interface Verbindung {
	ab: string;
	an: string;
	abschnitte: TarifAbschnitt[];
}
export interface TarifPreis {
	ok: true;
	ticket: string;
	name: string;
	tickets: number;
	gesamt: number;
	proPerson: number;
	preisAb: string | null;
	stand: string;
	quelle: string;
	hinweise: string[];
}
interface Ticket {
	id: string; name: string; familie: string; laender: string[]; max: number; werktags_ab: string; wochentage?: string[];
	preise: { ab: string | null; erste: number; weitere: number }[]; stand: string; quelle: string; ungeprueft?: string;
}
type Angebot = { ticket: Ticket; ab: string | null; erste: number; weitere: number };
type Plan = { cents: number; angebote: Angebot[] };

const ZONE = 'Europe/Berlin';
const weekdays = ['so', 'mo', 'di', 'mi', 'do', 'fr', 'sa'];
const regions: Record<string, string> = TABELLE.laender;
const no = (grund: string) => ({ ok: false as const, grund });

function land(halt?: string): string | undefined {
	const region = halt?.match(/de:(\d{2})\d{3}:/)?.[1];
	return region ? regions[region] : undefined;
}

function offer(ticket: Ticket, reisetag: string): Angebot | null {
	const price = ticket.preise.findLast((p) => p.ab === null || p.ab <= reisetag);
	return price ? { ticket, ab: price.ab, erste: Math.round(price.erste * 100), weitere: Math.round(price.weitere * 100) } : null;
}

function minPlan(angebote: Angebot[], persons: number): Plan {
	// In Cent rechnen, damit Festpreise und Gleichstände keine Rundungsfehler bekommen.
	const plans: Plan[] = [{ cents: 0, angebote: [] }];
	for (let n = 1; n <= persons; n++) {
		let best: Plan = { cents: Infinity, angebote: [] };
		for (const a of angebote) {
			for (let k = Math.min(n, a.ticket.max); k >= 1; k--) {
				const prev = plans[n - k], cents = prev.cents + a.erste + (k - 1) * a.weitere;
				if (cents < best.cents || (cents === best.cents && prev.angebote.length + 1 < best.angebote.length)) {
					best = { cents, angebote: [...prev.angebote, a] };
				}
			}
		}
		plans.push(best);
	}
	return plans[persons];
}

export function tarif(input: Verbindung & { reisetag: string; personen: number }): TarifPreis | { ok: false; grund: string } {
	const { abschnitte, ab, an, reisetag, personen } = input;
	if (!abschnitte.length) return no('nicht nur Nahverkehr');
	if (abschnitte.some((leg) => !leg.produkt)) return no('Verkehrsmittel eines Abschnitts unbekannt');
	if (abschnitte.some((leg) => !TABELLE.nahverkehr.includes(leg.produkt!))) return no('nicht nur Nahverkehr');

	const laender = new Set<string>();
	for (const leg of abschnitte) {
		const von = land(leg.vonHalt), nach = land(leg.nachHalt);
		if (!von || !nach) return no('Bundesland eines Halts nicht erkennbar');
		laender.add(von); laender.add(nach);
	}
	const start = new Date(ab), end = new Date(an);
	if (!Number.isFinite(+start) || !Number.isFinite(+end) || end < start || !isDate(reisetag)) return no('Reisezeit ungültig');
	if (!Number.isInteger(personen) || personen < 1 || personen > 80) return no('Personenzahl ungültig');

	const weekday = weekdays[new Date(reisetag + 'T00:00:00Z').getUTCDay()];
	const tickets: Ticket[] = TABELLE.tickets;
	const regional = tickets.filter((ticket) => (ticket.laender.includes('*') || [...laender].every((code) => ticket.laender.includes(code)))
		&& (!ticket.wochentage || ticket.wochentage.includes(weekday)));
	const day = localDay(start, ZONE);
	const time = new Intl.DateTimeFormat('de-DE', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' }).format(start);
	const workday = weekday !== 'sa' && weekday !== 'so';
	const inTime = regional.filter((ticket) => !workday || time >= ticket.werktags_ab);
	if (!inTime.length && regional.length) {
		const earliest = regional.map((ticket) => ticket.werktags_ab).sort()[0];
		return no(`Abfahrt ${time} liegt vor ${earliest} Uhr (werktags)`);
	}
	if (end >= zonedToUtc(addDays(day, 1), '03:00', ZONE)) return no('Ankunft nach 03:00 Uhr des Folgetags');

	const families = new Map<string, Angebot[]>();
	for (const ticket of inTime) {
		const a = offer(ticket, reisetag);
		if (!a) continue;
		if (!families.has(ticket.familie)) families.set(ticket.familie, []);
		families.get(ticket.familie)!.push(a);
	}
	const options = [...families].map(([name, offers]) => ({ name, ...minPlan(offers, personen) }));
	options.sort((a, b) => a.cents - b.cents || Number(a.name === 'qdl') - Number(b.name === 'qdl') || a.name.localeCompare(b.name));
	const best = options[0];
	if (!best) return no('Kein anwendbarer Tarif in der Preistabelle');

	const used = [...new Set(best.angebote)].sort((a, b) => b.ticket.max - a.ticket.max);
	const main = used[0];
	const notes = [
		'Alle Reisenden zählen voll; Namen aller Reisenden stehen auf dem Ticket.',
		'Gilt nur in Nahverkehrszügen; Feiertage nicht berücksichtigt.'
	];
	for (const a of used) {
		if (a.ticket.ungeprueft) notes.push(a.ticket.ungeprueft);
		notes.push(`Preisstand ${a.ticket.stand}`);
	}
	return {
		ok: true, ticket: main.ticket.id, name: main.ticket.name, tickets: best.angebote.length, gesamt: best.cents / 100,
		proPerson: Math.round(best.cents / personen) / 100, preisAb: main.ab, stand: main.ticket.stand,
		quelle: main.ticket.quelle, hinweise: [...new Set(notes)]
	};
}
