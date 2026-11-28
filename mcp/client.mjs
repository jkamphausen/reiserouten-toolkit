/** Gemeinsame Anmeldung für MCP und Kommandozeile. */
import path from 'node:path';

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

