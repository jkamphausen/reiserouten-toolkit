/**
 * Edge Function „reise“: einziger Weg zu den Daten und Quellen des Reiserouten-Toolkits.
 * Oberfläche (über den Reactor der Shell) und MCP-Server rufen dieselben Aktionen auf.
 *
 *   POST /functions/v1/reise   { action, ws, offline?, ...params }   Authorization: Bearer <Login-JWT>
 *
 * Zero Trust wie bei der Function „api“:
 *   1. Gateway prüft das JWT (verify_jwt = true).
 *   2. Hier: Token beim Auth-Server prüfen, Rolle im Arbeitsbereich prüfen.
 *   3. Eingaben und jedes zu speichernde Objekt prüfen (_shared/reise/modell.ts).
 *   4. Die Datenbankfunktionen prüfen Nutzer und Rolle erneut.
 * Anbieterabfragen laufen nur hier, nie im Browser: User-Agent, Abfragelimit,
 * Zwischenspeicher und Protokoll lassen sich nur an einer Stelle durchsetzen.
 *
 * Geheimnisse: REISE_CONTACT (Kontaktadresse für den User-Agent) kommt aus der
 * Umgebung der Function (lokal supabase/functions/.env), nie aus dem Code.
 * Schlüssel der Werkzeuge liegen verschlüsselt im Vault des Arbeitsbereichs (Namen REISE_…);
 * der Owner trägt sie ein, gelesen werden sie nur hier für den Abruf. Kein Wert geht an den Browser.
 */
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { BELEG_BUCKET, belegHash, Fail, type AnyDoc, type Beleg, type Env, type Files, type Kind, type Store } from '../_shared/reise/modell.ts';
import { Q } from '../_shared/reise/quellen.ts';
import { TOOLS } from '../_shared/reise/werkzeuge.ts';

const SECRET_NAMES = new Set(Object.values(Q).flatMap((c) => c.schluessel ? [c.schluessel] : []));
const BASE_NAMES = new Set(Object.values(Q).flatMap((c) => c.basis_env ? [c.basis_env] : []));

const URL_ = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CONTACT = (Deno.env.get('REISE_CONTACT') ?? '').trim() || null;
const ORIGINS = (Deno.env.get('TOOLKITS_ORIGINS') ?? 'http://localhost:5180,http://127.0.0.1:5180').split(',').map((s) => s.trim()).filter(Boolean);
const db = createClient(URL_, SERVICE, { db: { schema: 'api' }, auth: { persistSession: false, autoRefreshToken: false } });

const MAX_BODY = 4_500_000;
const RANK: Record<string, number> = { viewer: 1, editor: 2, owner: 3 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function respond(req: Request, status: number, body: unknown): Response {
	const origin = req.headers.get('origin') ?? '';
	return new Response(body === null ? null : JSON.stringify(body), {
		status,
		headers: {
			'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0], 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
			'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Max-Age': '600', Vary: 'Origin',
			'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
		}
	});
}

/** SQLSTATE der api-Funktionen → Fehler mit HTTP-Status. Unbekanntes geht nie im Wortlaut nach außen. */
async function rpc<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T> {
	const { data, error } = await db.rpc(fn, args);
	if (!error) return data as T;
	switch (error.code) {
		case 'TK401': throw new Fail('Nicht angemeldet.', 401);
		case 'TK403': throw new Fail('Keine Berechtigung.', 403);
		case 'TK404': throw new Fail('Nicht gefunden.', 404);
		case 'TK409': throw new Fail('Die Daten wurden gleichzeitig von anderer Stelle geändert. Bitte den Schritt wiederholen.', 409);
		case 'TK422': throw new Fail('Ungültige Eingabe: ' + (error.message ?? ''), 422);
		default: console.error('DB-Fehler', fn, error.code); throw new Fail('Serverfehler.', 500);
	}
}

type Meta = { id: string; key: string; version: number; deleted: boolean; data?: AnyDoc };
const TITLE: Record<Kind, (d: AnyDoc) => string> = {
	event: (d) => (d as { name: string }).name, school: (d) => (d as { name: string }).name,
	group: () => '', option: () => '', beleg: (d) => (d as Beleg).bezeichnung, belegpreis: () => ''
};

/** Speicher eines Auftrags: Dokumente über die geprüften api-Funktionen, mit Versionsprüfung. */
function makeStore(user: string, ws: string): Store {
	const known = new Map<string, { id: string; version: number }>();
	const who = { p_user: user, p_ws: ws };
	return {
		async list<T extends AnyDoc>(kind: Kind) {
			const docs = await rpc<Meta[]>('docs_list', { ...who, p_toolkit: 'reise', p_kinds: [kind], p_with_data: true, p_include_deleted: true });
			for (const d of docs) known.set(`${kind}:${d.key}`, { id: d.id, version: d.version });
			return docs.filter((d) => !d.deleted && d.data?.id === d.key).map((d) => d.data as T);
		},
		async put(kind, doc) {
			const m = await rpc<Meta>('doc_put', { ...who, p_toolkit: 'reise', p_kind: kind, p_key: doc.id, p_title: TITLE[kind](doc).slice(0, 300), p_data: doc, p_base_version: known.get(`${kind}:${doc.id}`)?.version ?? 0 });
			known.set(`${kind}:${doc.id}`, { id: m.id, version: m.version });
		},
		async remove(kind, id) {
			const k = known.get(`${kind}:${id}`);
			if (!k) return;
			const m = await rpc<Meta>('doc_delete', { ...who, p_id: k.id, p_base_version: k.version });
			known.set(`${kind}:${id}`, { id: m.id, version: m.version });
		},
		cacheGet: (provider, key) => rpc('reise_cache_get', { ...who, p_provider: provider, p_key: key }),
		async cachePut(provider, key, request, response) { await rpc('reise_cache_put', { ...who, p_provider: provider, p_key: key, p_request: request, p_response: response }); },
		claim: (provider, intervalMs, dayLimit, monthLimit, cost) => rpc('reise_tool_claim', {
			...who, p_provider: provider, p_interval_ms: intervalMs, p_day_limit: dayLimit, p_month_limit: monthLimit,
			p_per_call: cost?.perCallCents ?? 0, p_cap: cost?.capCents ?? null
		}),
		async release(provider, lease) { await rpc('reise_tool_release', { ...who, p_provider: provider, p_lease: lease }); },
		async block(provider, reason) { await rpc('reise_block', { ...who, p_provider: provider, p_reason: reason }); },
		async pause(provider, until) { await rpc('reise_tool_pause', { ...who, p_provider: provider, p_until: until }); },
		async setProvider(provider, enabled, event = '') {
			await rpc('reise_tool_set', { ...who, p_provider: provider, p_event: event, p_enabled: enabled });
		},
		switches: (event = '') => rpc('reise_tool_switches', { ...who, p_event: event }),
		states: () => rpc('reise_tool_states', who),
		monthCosts: () => rpc('reise_tool_month_costs', who),
		async log(e) {
			await rpc('reise_tool_event', {
				...who, p_run: e.run, p_event: e.event, p_group: e.group, p_provider: e.provider, p_job: e.job,
				p_state: e.state, p_ms: Math.round(e.ms), p_cost: e.costCents, p_summary: e.summary, p_cached: e.cached,
				p_input: e.input ?? null, p_output: e.output ?? null
			});
		},
		logs: (limit) => rpc('reise_logs', { ...who, p_limit: limit }),
		async prune(days) { await rpc('reise_tool_prune', { ...who, p_days: days }); },
		runLog: (run, after) => rpc('reise_tool_run_log', { ...who, p_run: run, p_after: after }),
		logDetail: (id) => rpc('reise_tool_log_detail', { ...who, p_id: id }),
		runs: (event, limit) => rpc('reise_tool_runs', { ...who, p_event: event, p_limit: limit }),
		keyNames: () => rpc('reise_key_names', who),
		keyGet: (name) => rpc('reise_key_get', { ...who, p_name: name }),
		async keySet(name, value) { await rpc('reise_key_set', { ...who, p_name: name, p_value: value }); },
		async keyDelete(name) { await rpc('reise_key_delete', { ...who, p_name: name }); },
		async correctionAdd(eintraege) {
			await rpc('reise_correction_add', { ...who, p_entries: eintraege });
		},
		corrections: (limit) => rpc('reise_corrections', { ...who, p_limit: limit })
	};
}

/** Nur geprüfte Hashes dienen als Objektname. Der Präfix kommt aus der Rollenprüfung. */
function makeFiles(workspace: string): Files {
	const ws = workspace.toLowerCase();
	const bucket = db.storage.from(BELEG_BUCKET);
	const pathFor = (sha256: string) => {
		if (!belegHash(sha256)) throw new Fail('SHA-256 des Belegs ungültig.');
		return `${ws}/${sha256}`;
	};
	const failure = (operation: string, error?: unknown) => {
		const status = (error as { status?: unknown } | null)?.status;
		console.error('Belegspeicher', operation, typeof status === 'number' ? status : '');
		return new Fail('Dateispeicher nicht erreichbar.', 502);
	};
	return {
		async uploadToken(sha256) {
			const path = pathFor(sha256);
			const { data, error } = await bucket.createSignedUploadUrl(path);
			if (error || !data?.token) throw failure('Upload-Token', error ?? undefined);
			return { bucket: BELEG_BUCKET, path, token: data.token };
		},
		async viewToken(sha256, seconds) {
			const path = pathFor(sha256);
			const { data, error } = await bucket.createSignedUrl(path, seconds);
			if (error || !data?.signedUrl) throw failure('Abruf-Token', error ?? undefined);
			try {
				const token = new URL(data.signedUrl).searchParams.get('token');
				if (token) return { bucket: BELEG_BUCKET, path, token };
			} catch {
				// Einen fehlerhaften URL-Wert mit Token nie ins Protokoll übernehmen.
			}
			throw failure('Abruf-Token');
		},
		async read(sha256) {
			const path = pathFor(sha256);
			let downloadError: unknown;
			try {
				const { data, error } = await bucket.download(path);
				if (!error && data) return new Uint8Array(await data.arrayBuffer());
				downloadError = error;
			} catch (error) {
				downloadError = error;
			}
			// Ältere Clients reichen den Fehlercode des Storage-Dienstes nicht zuverlässig weiter.
			const { data, error } = await bucket.list(ws, { search: sha256, limit: 1 }).catch(() => ({ data: null, error: true }));
			if (!error && data && !data.some(row => row.name === sha256)) return null;
			throw failure('Lesen', downloadError);
		},
		async remove(sha256s) {
			const paths = sha256s.map(pathFor);
			const batch = 100;
			for (let i = 0; i < paths.length; i += batch) {
				const { error } = await bucket.remove(paths.slice(i, i + batch));
				if (error) throw failure('Löschen', error);
			}
		},
		async list() {
			const files: Awaited<ReturnType<Files['list']>> = [];
			const limit = 100;
			for (let offset = 0; ; offset += limit) {
				const { data, error } = await bucket.list(ws, { limit, offset, sortBy: { column: 'name', order: 'asc' } });
				if (error) throw failure('Auflisten', error);
				for (const row of data) {
					const at = row.updated_at ?? row.created_at;
					if (belegHash(row.name) && at) files.push({ sha256: row.name, at });
				}
				if (data.length < limit) return files;
			}
		}
	};
}

Deno.serve(async (req) => {
	if (req.method === 'OPTIONS') return respond(req, 204, null);
	let user: string | null = null, ws: string | null = null, action = '?';
	try {
		if (req.method !== 'POST') throw new Fail('Nur POST.', 405);
		const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
		if (!jwt) throw new Fail('Nicht angemeldet.', 401);
		const { data: auth, error: authErr } = await db.auth.getUser(jwt);
		if (authErr || !auth?.user) throw new Fail('Anmeldung ungültig oder abgelaufen.', 401);
		if (auth.user.role !== 'authenticated') throw new Fail('Keine Berechtigung.', 403);
		user = auth.user.id;

		const raw = await req.text();
		if (raw.length > MAX_BODY) throw new Fail('Anfrage zu groß.', 413);
		let p: Record<string, unknown>;
		try { p = JSON.parse(raw); } catch { throw new Fail('Kein gültiges JSON.'); }
		if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Fail('Erwartet ein Objekt.');
		const requested = typeof p.action === 'string' ? p.action.slice(0, 40) : '?';
		const tool = Object.hasOwn(TOOLS, requested) ? TOOLS[requested] : null;
		if (!tool) throw new Fail('Unbekannte Aktion.');
		action = requested;
		if (typeof p.ws !== 'string' || !UUID.test(p.ws)) throw new Fail('ws muss eine UUID sein.');
		ws = p.ws;
		const role = await rpc<string | null>('member_role', { p_user: user, p_ws: ws });
		if (!role || RANK[role] < RANK[tool.min]) throw new Fail('Keine Berechtigung für diesen Arbeitsbereich.', 403);

		const env: Env = {
			store: makeStore(user, ws), files: makeFiles(ws), fetch, now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
			contact: CONTACT, offline: p.offline === true,
			secret: (name) => SECRET_NAMES.has(name) ? Deno.env.get(name) || null : null,
			base: (name) => BASE_NAMES.has(name) ? Deno.env.get(name) || null : null
		};
		return respond(req, 200, { ok: true, data: await tool.run(env, p) });
	} catch (e) {
		const belege = /^(?:receipt_|fare_)/.test(action);
		if (!(e instanceof Fail)) console.error('Reise-Fehler', action, belege ? undefined : e);
		const err = e instanceof Fail ? e : new Fail('Serverfehler.', 500);
		if (err.status !== 409) {
			const { error } = await db.rpc('audit', { p_user: user, p_ws: ws, p_action: `reise.${action}`.slice(0, 60), p_target: null, p_ok: false, p_detail: { status: err.status, ...(err.status === 422 && !belege ? { message: err.message.slice(0, 200) } : {}) } });
			if (error) console.error('Audit fehlgeschlagen', error);
		}
		const code = ({ 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 422: 'invalid' } as Record<number, string>)[err.status] ?? 'server';
		return respond(req, err.status, { ok: false, error: { code, message: err.message } });
	}
});
