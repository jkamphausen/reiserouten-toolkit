/** Gemeinsame Anmeldung für MCP und Kommandozeile. */
import path from 'node:path';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { belegDateiMedia } from '../supabase/functions/_shared/reise/belege.ts';
import { BELEG_BUCKET, BELEG_DATEIBYTES } from '../supabase/functions/_shared/reise/modell.ts';

try { process.loadEnvFile(path.join(import.meta.dirname, '.env')); } catch { /* Werte können auch aus der Umgebung kommen */ }
const { REISE_SUPABASE_URL: BASE, REISE_ANON_KEY: ANON, REISE_USER: USER, REISE_PASSWORD: PASS } = process.env;
let workspace = process.env.REISE_WORKSPACE || null;

// ---------- Anmeldung und Aufruf ----------
let session = null;
async function token() {
	if (session && session.expires > Date.now() + 60000) return session.token;
	if (!BASE || !ANON || !USER || !PASS) throw new Error('Zugang fehlt: REISE_SUPABASE_URL, REISE_ANON_KEY, REISE_USER und REISE_PASSWORD in mcp/.env eintragen.');
	const r = await fetch(`${BASE}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: USER, password: PASS }) });
	const j = await r.json().catch(() => null);
	if (!r.ok || !j?.access_token) throw new Error('Anmeldung fehlgeschlagen. Nutzer und Passwort in mcp/.env prüfen.');
	session = { token: j.access_token, expires: Date.now() + j.expires_in * 1000 };
	return session.token;
}
async function post(fn, body) {
	const r = await fetch(`${BASE}/functions/v1/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}`, apikey: ANON }, body: JSON.stringify(body) });
	const j = await r.json().catch(() => null);
	if (!r.ok || !j?.ok) throw new Error(j?.error?.message ?? `Server antwortet mit ${r.status}.`);
	return j.data;
}
export async function call(action, params = {}) {
	if (!workspace) {
		const s = await post('api', { action: 'session' });
		workspace = s.workspaces?.[0]?.id;
		if (!workspace) throw new Error('Der Nutzer gehört zu keinem Arbeitsbereich.');
	}
	return post('reise', { action, ws: workspace, ...params });
}


const DATEI_ART = { pdf:'pdf', png:'bild', jpg:'bild', jpeg:'bild', webp:'bild', heic:'bild', eml:'email', csv:'excel', xlsx:'excel' };

async function uploadBeleg({ path, token }, bytes, media) {
	if (!/^[0-9a-f-]{36}\/[0-9a-f]{64}$/.test(path) || typeof token !== 'string' || !token) {
		throw new Error('Ungültiger Upload-Token.');
	}
	const url = new URL(`${BASE.replace(/\/$/, '')}/storage/v1/object/upload/sign/${BELEG_BUCKET}/${path}`);
	url.searchParams.set('token', token);
	const response = await fetch(url, {
		method: 'PUT', headers: { apikey: ANON, 'Content-Type': media, 'x-upsert': 'false' }, body: bytes
	}).catch(() => null);
	if (!response?.ok) throw new Error('Belegdatei konnte nicht hochgeladen werden.');
}

export async function putReceiptFile(file, explicitArt) {
	const art = explicitArt ?? DATEI_ART[path.extname(file).slice(1).toLowerCase()];
	if (!['pdf', 'bild', 'email', 'excel'].includes(art)) throw new Error('Unbekannte Belegart. Bitte art angeben.');
	// Begrenzt lesen, auch wenn die Quelldatei währenddessen wächst.
	const handle = await open(file, 'r').catch(() => null);
	if (!handle) throw new Error('Belegdatei konnte nicht geöffnet werden.');
	let bytes;
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size < 1 || info.size > BELEG_DATEIBYTES) {
			throw new Error('Erwartet eine Datei mit höchstens 11 MiB.');
		}
		const buffer = Buffer.alloc(info.size);
		let read = 0;
		while (read < buffer.length) {
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
			if (!bytesRead) throw new Error('Belegdatei wurde während des Lesens geändert.');
			read += bytesRead;
		}
		if ((await handle.stat()).size !== info.size) throw new Error('Belegdatei wurde während des Lesens geändert.');
		bytes = buffer;
	} finally {
		await handle.close();
	}
	const media = belegDateiMedia(art, bytes);
	if (!media) throw new Error('Dateityp passt nicht zur Belegart.');
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	const ticket = await call('receipt_upload', { sha256, art, bytes: bytes.length });
	if (ticket.duplicate) return ticket;
	await uploadBeleg(ticket.upload, bytes, media);
	return call('receipt_add', { sha256, art });
}
