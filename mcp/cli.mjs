#!/usr/bin/env node
/** Einzelaufrufe über dieselbe Edge Function wie MCP. */
import { pathToFileURL } from 'node:url';

const usage = 'Aufruf: tool list oder tool run <id> --von <lat,lon> --nach <lat,lon> --datum <JJJJ-MM-TT>'
	+ ' oder tool run ezb_kurs --waehrung <ISO-4217> --datum <JJJJ-MM-TT>';
const flags = new Set(['--von', '--nach', '--datum', '--zeit', '--richtung', '--verkehrsmittel', '--personen', '--woche', '--frisch', '--waehrung']);

function pair(text, label, min, max, integer = false) {
	const parts = text.split(',');
	const values = parts.map(Number);
	if (parts.length !== 2 || parts.some(v => !v.trim())
		|| values.some((v, i) => !Number.isFinite(v) || v < min[i] || v > max[i] || (integer && !Number.isInteger(v)))) {
		throw new Error(`Ungültige Angabe für ${label}.`);
	}
	return values;
}

export function parseArgs(args) {
	const [command, action, provider, ...rest] = args;
	if (command === 'tool' && action === 'list' && args.length === 2) return { action: 'provider_status' };
	if (command !== 'tool' || action !== 'run' || !provider || provider.startsWith('-')) throw new Error(usage);
	const options = new Map();
	for (let i = 0; i < rest.length; i++) {
		const flag = rest[i];
		if (!flags.has(flag) || options.has(flag)) throw new Error(`Unbekannte oder doppelte Option: ${flag}`);
		if (flag === '--frisch') { options.set(flag, true); continue; }
		const value = rest[++i];
		if (!value || value.startsWith('--')) throw new Error(`Wert für ${flag} fehlt.`);
		options.set(flag, value);
	}
	const ezb = provider === 'ezb_kurs';
	for (const flag of ezb ? ['--waehrung', '--datum'] : ['--von', '--nach', '--datum']) if (!options.has(flag)) throw new Error(`${flag} ist erforderlich.`);
	const point = flag => {
		if (!options.has(flag)) return { lat: 0, lon: 0 };
		const [lat, lon] = pair(options.get(flag), flag, [-90, -180], [90, 180]);
		return { lat, lon };
	};
	const datum = options.get('--datum'), zeit = options.get('--zeit');
	const richtung = options.get('--richtung'), verkehrsmittel = options.get('--verkehrsmittel');
	if (!/^\d{4}-\d{2}-\d{2}$/.test(datum) || !Number.isFinite(Date.parse(datum))
		|| new Date(datum).toISOString().slice(0, 10) !== datum) throw new Error('Ungültiges Datum. Erwartet wird JJJJ-MM-TT.');
	if (zeit && !/^([01]\d|2[0-3]):[0-5]\d$/.test(zeit)) throw new Error('Ungültige Zeit. Erwartet wird HH:MM.');
	if (richtung && !['hin', 'rueck'].includes(richtung)) throw new Error('Richtung muss hin oder rueck sein.');
	if (verkehrsmittel && !['bahn', 'fernbus', 'flug'].includes(verkehrsmittel)) throw new Error('Verkehrsmittel muss bahn, fernbus oder flug sein.');
	const waehrung = options.get('--waehrung');
	if (waehrung && (!ezb || !/^[A-Z]{3}$/.test(waehrung))) {
		throw new Error('--waehrung ist für ezb_kurs vorgesehen und braucht drei Großbuchstaben.');
	}
	const input = { von: point('--von'), nach: point('--nach'), datum };
	if (waehrung) input.waehrung = waehrung;
	if (zeit) input.zeit = zeit;
	if (richtung) input.richtung = richtung;
	if (verkehrsmittel) input.verkehrsmittel = verkehrsmittel;
	if (options.has('--personen')) {
		const [jugendliche, erwachsene] = pair(options.get('--personen'), '--personen', [0, 0], [60, 20], true);
		input.personen = { jugendliche, erwachsene };
	}
	const params = { provider, input };
	if (options.has('--woche')) params.event = options.get('--woche');
	if (options.has('--frisch')) params.fresh = true;
	return { action: 'provider_run', params };
}

async function main() {
	const { action, params } = parseArgs(process.argv.slice(2));
	const { call } = await import('./client.mjs');
	const data = await call(action, params);
	if (action === 'provider_status') console.log(JSON.stringify(data.providers, null, 2));
	else {
		console.log(JSON.stringify(data.result, null, 2));
		for (const event of data.events) console.log(JSON.stringify(event));
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
