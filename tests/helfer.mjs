// Speicher im Arbeitsspeicher und ein Netz-Ersatz, der nur aufgezeichnete Antworten kennt.
import fs from 'node:fs';
import path from 'node:path';

const REC = path.join(import.meta.dirname, 'aufzeichnungen');
const clone = (x) => JSON.parse(JSON.stringify(x));

export function memoryStore(clock) {
	const docs = { event: new Map(), school: new Map(), group: new Map(), option: new Map(), beleg: new Map(), belegpreis: new Map() };
	const cache = new Map(), states = {}, logs = [], overrides = new Map(), keys = new Map(), korrekturen = [];
	let nextId = 1;
	const st = (id) => (states[id] ??= { enabled: true, blockedAt: null, reason: null, day: null, count: 0, lastAt: null, lastError: null });
	return {
		docs, cache, entries: logs, writes: 0,
		async list(kind) { return [...docs[kind].values()].map(clone); },
		async put(kind, doc) { this.writes++; docs[kind].set(doc.id, clone(doc)); },
		async remove(kind, id) { this.writes++; docs[kind].delete(id); },
		async cacheGet(p, key) { const c = cache.get(p + key); return c ? clone(c) : null; },
		async cachePut(p, key, request, response) { cache.set(p + key, { response: clone(response), at: clock().toISOString() }); },
		async claim(p, intervalMs, dayLimit, monthLimit = null) {
			const s = st(p), day = clock().toISOString().slice(0, 10);
			if (s.day !== day) { s.day = day; s.count = 0; }
			const month = day.slice(0, 7);
			if (s.month !== month) { s.month = month; s.monthCount = 0; }
			if (monthLimit != null && s.monthCount >= monthLimit) return { ok: false, waitMs: 0, reason: 'month' };
			if (dayLimit != null && s.count >= dayLimit) return { ok: false, waitMs: 0, count: s.count };
			const last = s.lastAt ? Date.parse(s.lastAt) : 0, at = Math.max(clock().getTime(), last + intervalMs);
			s.count++; s.monthCount++; s.lastAt = new Date(at).toISOString();
			return { ok: true, waitMs: at - clock().getTime(), count: s.count };
		},
		async block(p, reason) { Object.assign(st(p), { enabled: false, blockedAt: clock().toISOString(), reason, lastError: reason }); },
		async setProvider(p, enabled, event = '') {
			const key = event + '|' + p;
			if (enabled === null) overrides.delete(key); else overrides.set(key, enabled);
			if (!event && enabled === true) Object.assign(st(p), { enabled, blockedAt: null, reason: null });
			else if (!event) st(p).enabled = enabled;
		},
		async switches(event = '') {
			return Object.fromEntries([...overrides].filter(([key]) => key.startsWith(event + '|')).map(([key, value]) => [key.split('|')[1], value]));
		},
		async pause(p, until) { st(p).pausedUntil = until; },
		async monthCosts() {
			const month = clock().toISOString().slice(0, 7), costs = {};
			for (const e of logs) if (e.at?.startsWith(month)) costs[e.provider] = (costs[e.provider] ?? 0) + (e.costCents || 0);
			return costs;
		},
		async prune(days) {
			const cutoff = +clock() - days * 86400000;
			for (let i = logs.length - 1; i >= 0; i--) if (Date.parse(logs[i].at) < cutoff) logs.splice(i, 1);
		},
		async runLog(run, after) { return logs.filter(e => e.run === run && e.id > after).map(({ input, output, ...e }) => e); },
		async logDetail(id) {
			const e = logs.find(e => e.id === id);
			return e ? { input: e.input ?? null, output: e.output ?? null } : null;
		},
		async runs(event, limit) {
			const runs = new Map();
			for (const e of logs.filter(e => e.event === event)) {
				const r = runs.get(e.run) ?? { run: e.run, startedAt: e.at, events: 0, errors: 0, skipped: 0, costCents: 0 };
				r.endedAt = e.at;
				r.events++;
				r.errors += e.state === 'fehler';
				r.skipped += e.state === 'uebersprungen';
				r.costCents += e.costCents;
				runs.set(e.run, r);
			}
			return [...runs.values()].reverse().slice(0, limit);
		},
		async states() { return clone(states); },
		async log(e) {
			logs.push({ ...e, id: nextId++, at: clock().toISOString() });
			const state = states[e.provider];
			if (!state) return;
			if (e.state === 'fehler') state.lastError = e.summary.slice(0, 200);
			else if (['ok', 'leer'].includes(e.state) && !e.cached) state.lastError = null;
		},
		async logs(n) { return logs.slice(-n); },
		keys,
		async keyNames() { return Object.fromEntries([...keys].map(([name, key]) => [name, key.at])); },
		async keyGet(name) { return keys.get(name)?.value ?? null; },
		async keySet(name, value) { keys.set(name, { value, at: clock().toISOString() }); },
		async keyDelete(name) { keys.delete(name); },
		korrekturen,
		async correctionAdd(list) { for (const e of list) korrekturen.push({ ...clone(e), id: korrekturen.length + 1, at: clock().toISOString() }); },
		async corrections(limit) { return korrekturen.slice(-limit).reverse().map(clone); }
	};
}

/** Privater Dateispeicher für Tests. Uploads werden durch Auflegen der Bytes simuliert. */
export function memoryFiles(clock) {
	const objects = new Map();
	const target = (sha256, token) => ({
		bucket: 'reise-belege', path: '00000000-0000-4000-8000-000000000001/' + sha256, token
	});
	return {
		objects, failRemove: false,
		async uploadToken(sha256) { return target(sha256, 'upload-token'); },
		async viewToken(sha256, seconds) { return target(sha256, 'view-' + seconds); },
		async read(sha256) { return objects.get(sha256)?.bytes.slice() ?? null; },
		async remove(hashes) {
			if (this.failRemove) throw Object.assign(new Error('Dateispeicher nicht erreichbar.'), { status:502 });
			for (const hash of hashes) objects.delete(hash);
		},
		async list() { return [...objects].map(([sha256, { at }]) => ({ sha256, at })); },
		async hochladen(content, { sha256, at = clock().toISOString() } = {}) {
			const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
			const digest = await crypto.subtle.digest('SHA-256', bytes);
			const hash = sha256 ?? Buffer.from(digest).toString('hex');
			objects.set(hash, { bytes, at });
			return hash;
		}
	};
}

const PLACES = { '50.06': 'krakow', '47.49': 'budapest', '45.76': 'lyon' };
/** Antwortet wie Transitous, aber nur aus tests/aufzeichnungen. Alles andere: leere Liste. */
export function recordedFetch(calls = []) {
	return async (url, init) => {
		const u = new URL(url);
		calls.push({ url: String(url), ua: new Headers(init?.headers).get('User-Agent') });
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
	const store = memoryStore(clock), files = memoryFiles(clock), calls = [], slept = [];
	const env = { store, files, fetch: recordedFetch(calls), now: clock, sleep: async (ms) => { slept.push(ms); now = new Date(now.getTime() + ms); }, contact: 'test@example.org', secret: () => null, base: () => null, ...over };
	return { env, store, files, calls, slept, advance: (ms) => { now = new Date(now.getTime() + ms); } };
}
