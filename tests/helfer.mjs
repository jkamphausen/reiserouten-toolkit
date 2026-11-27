// Speicher im Arbeitsspeicher und ein Netz-Ersatz, der nur aufgezeichnete Antworten kennt.
import fs from 'node:fs';
import path from 'node:path';

const REC = path.join(import.meta.dirname, 'aufzeichnungen');
const clone = (x) => JSON.parse(JSON.stringify(x));

export function memoryStore(clock) {
	const docs = { event: new Map(), school: new Map(), group: new Map(), option: new Map() };
	const cache = new Map(), states = {}, logs = [];
	const st = (id) => (states[id] ??= { enabled: true, blockedAt: null, reason: null, day: null, count: 0, lastAt: null, lastError: null });
	return {
		docs, cache, entries: logs, writes: 0,
		async list(kind) { return [...docs[kind].values()].map(clone); },
		async put(kind, doc) { this.writes++; docs[kind].set(doc.id, clone(doc)); },
		async remove(kind, id) { this.writes++; docs[kind].delete(id); },
		async cacheGet(p, key) { const c = cache.get(p + key); return c ? clone(c) : null; },
		async cachePut(p, key, request, response) { cache.set(p + key, { response: clone(response), at: clock().toISOString() }); },
		async claim(p, intervalMs, dayLimit) {
			const s = st(p), day = clock().toISOString().slice(0, 10);
			if (s.day !== day) { s.day = day; s.count = 0; }
			if (s.count >= dayLimit) return { ok: false, waitMs: 0, count: s.count };
			const last = s.lastAt ? Date.parse(s.lastAt) : 0, at = Math.max(clock().getTime(), last + intervalMs);
			s.count++; s.lastAt = new Date(at).toISOString();
			return { ok: true, waitMs: at - clock().getTime(), count: s.count };
		},
		async block(p, reason) { Object.assign(st(p), { enabled: false, blockedAt: clock().toISOString(), reason, lastError: reason }); },
		async setProvider(p, enabled) { Object.assign(st(p), { enabled, blockedAt: null, reason: null }); },
		async states() { return clone(states); },
		async log(e) { logs.push(e); },
		async logs(n) { return logs.slice(-n); }
	};
}

const PLACES = { '50.06': 'krakow', '47.49': 'budapest', '45.76': 'lyon' };
/** Antwortet wie Transitous, aber nur aus tests/aufzeichnungen. Alles andere: leere Liste. */
export function recordedFetch(calls = []) {
	return async (url, init) => {
		const u = new URL(url);
		calls.push({ url: String(url), ua: init?.headers?.['User-Agent'] });
		if (u.hostname !== 'api.transitous.org') throw new TypeError('Netz ist in Tests gesperrt: ' + u.hostname);
		const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
		if (u.pathname.endsWith('/plan')) {
			const name = PLACES[(u.searchParams.get('fromPlace') ?? '').slice(0, 5)];
			if (!name) return json({ itineraries: [] });
			const rec = JSON.parse(fs.readFileSync(path.join(REC, `plan-${name}.json`), 'utf8'));
			const coach = u.searchParams.get('transitModes').includes('COACH');
			return json({ itineraries: rec.itineraries.filter((it) => coach || !it.legs.some((l) => l.mode === 'COACH')) });
		}
		return json([]);
	};
}

export function makeEnv(over = {}) {
	let now = new Date('2026-11-27T10:00:00Z');
	const clock = () => now;
	const store = memoryStore(clock), calls = [], slept = [];
	const env = { store, fetch: recordedFetch(calls), now: clock, sleep: async (ms) => { slept.push(ms); now = new Date(now.getTime() + ms); }, contact: 'test@example.org', ...over };
	return { env, store, calls, slept, advance: (ms) => { now = new Date(now.getTime() + ms); } };
}
