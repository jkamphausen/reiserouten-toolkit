/**
 * Tabellen lesen und schreiben: CSV und Excel (xlsx), ohne fremde Bibliothek.
 * Excel: nur das, was hier gebraucht wird – ein Blatt, Text und Zahlen.
 */

// ---------- CSV ----------
export function parseCsv(text: string): string[][] {
	text = text.replace(/^﻿/, '');
	const first = text.split(/\r?\n/, 1)[0] ?? '';
	const sep = [';', '\t', ','].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
	const rows: string[][] = [];
	let row: string[] = [], cell = '', q = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (q) {
			if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
			else if (c === '"') q = false;
			else cell += c;
		} else if (c === '"' && cell === '') q = true;
		else if (c === sep) { row.push(cell); cell = ''; }
		else if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			row.push(cell); rows.push(row); row = []; cell = '';
		} else cell += c;
	}
	if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
	return rows;
}

// ---------- Import von Schulen und Gruppen ----------
export const SPALTEN = ['schule', 'ort', 'land', 'schueler', 'begleitungen', 'altersgruppen', 'zusatztag', 'lat', 'lon'];
const PFLICHT = ['schule', 'ort', 'land', 'schueler', 'begleitungen'];
export interface ImportRow { line: number; schule: string; ort: string; land: string; schueler: number; begleitungen: number; altersgruppen: string; zusatztag: number; lat: number | null; lon: number | null }
export interface ImportError { line: number; message: string }

const head = (s: string) => s.trim().toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/[^a-z]/g, '').replace(/^schueler.*/, 'schueler').replace(/^begleit.*/, 'begleitungen').replace(/^alter.*/, 'altersgruppen');
const num = (s: string) => (s.trim() === '' ? NaN : Number(s.trim().replace(',', '.')));

/** Feste Spalten, Kopfzeile Pflicht. Fehlerhafte Zeilen werden einzeln gemeldet, der Rest wird übernommen. */
export function readImport(table: string[][]): { rows: ImportRow[]; errors: ImportError[] } {
	const rows: ImportRow[] = [], errors: ImportError[] = [];
	const cols = (table[0] ?? []).map(head);
	const missing = PFLICHT.filter((c) => !cols.includes(c));
	if (missing.length) return { rows, errors: [{ line: 1, message: `Kopfzeile: Spalte fehlt: ${missing.join(', ')}. Erwartet: ${SPALTEN.join(';')}` }] };
	const seen = new Set<string>();
	for (let i = 1; i < table.length; i++) {
		const line = i + 1, r = table[i];
		if (r.every((c) => !String(c ?? '').trim())) continue;
		const v = (c: string) => String(r[cols.indexOf(c)] ?? '').trim();
		const err: string[] = [];
		const schule = v('schule'), ort = v('ort'), land = v('land').toUpperCase();
		if (!schule) err.push('Schule fehlt');
		if (schule.length > 120) err.push('Schulname zu lang');
		if (!ort) err.push('Ort fehlt');
		if (!/^[A-Z]{2}$/.test(land)) err.push('Land muss ein zweistelliges Kürzel sein (z. B. PL)');
		const schueler = num(v('schueler')), begleitungen = num(v('begleitungen'));
		if (!Number.isInteger(schueler) || schueler < 0 || schueler > 60) err.push('Schüler:innen muss eine ganze Zahl von 0 bis 60 sein');
		if (!Number.isInteger(begleitungen) || begleitungen < 0 || begleitungen > 20) err.push('Begleitungen muss eine ganze Zahl von 0 bis 20 sein');
		if (!err.length && schueler + begleitungen < 1) err.push('Gruppe ohne Personen');
		const zt = v('zusatztag') === '' ? 0 : num(v('zusatztag').replace(/^ja$/i, '1').replace(/^nein$/i, '0'));
		if (![0, 1].includes(zt)) err.push('Zusatztag muss 0 oder 1 sein');
		const lat = v('lat') === '' ? null : num(v('lat')), lon = v('lon') === '' ? null : num(v('lon'));
		if ((lat === null) !== (lon === null)) err.push('lat und lon nur zusammen');
		if (lat !== null && !(Math.abs(lat) <= 90)) err.push('lat ungültig');
		if (lon !== null && !(Math.abs(lon) <= 180)) err.push('lon ungültig');
		const key = `${schule}|${ort}|${land}`.toLowerCase();
		if (!err.length && seen.has(key)) err.push('Schule steht doppelt in der Datei');
		if (err.length) { errors.push({ line, message: err.join('; ') }); continue; }
		seen.add(key);
		rows.push({ line, schule, ort, land, schueler, begleitungen, altersgruppen: v('altersgruppen').slice(0, 60), zusatztag: zt, lat, lon });
	}
	return { rows, errors };
}

// ---------- Excel schreiben ----------
const enc = new TextEncoder(), dec = new TextDecoder();
const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
const colName = (i: number) => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
let CRC: Uint32Array | null = null;
function crc32(b: Uint8Array) {
	CRC ??= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
	let c = 0xffffffff;
	for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
/** ZIP ohne Kompression (Methode 0) */
function zip(files: [string, string][]): Uint8Array {
	const parts: Uint8Array[] = [], central: Uint8Array[] = [];
	let off = 0;
	for (const [name, text] of files) {
		const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
		const h = new DataView(new ArrayBuffer(30));
		h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(14, crc, true);
		h.setUint32(18, d.length, true); h.setUint32(22, d.length, true); h.setUint16(26, n.length, true);
		const c = new DataView(new ArrayBuffer(46));
		c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint32(16, crc, true);
		c.setUint32(20, d.length, true); c.setUint32(24, d.length, true); c.setUint16(28, n.length, true); c.setUint32(42, off, true);
		parts.push(new Uint8Array(h.buffer), n, d); central.push(new Uint8Array(c.buffer), n);
		off += 30 + n.length + d.length;
	}
	const cs = central.reduce((s, p) => s + p.length, 0);
	const e = new DataView(new ArrayBuffer(22));
	e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cs, true); e.setUint32(16, off, true);
	const out = new Uint8Array(off + cs + 22);
	let p = 0;
	for (const x of [...parts, ...central, new Uint8Array(e.buffer)]) { out.set(x, p); p += x.length; }
	return out;
}

export type Cell = string | number | null;
/** Ein Blatt; erste Zeile fett. */
export function writeXlsx(sheet: string, rows: Cell[][]): Uint8Array {
	const body = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => {
		const ref = `${colName(j)}${i + 1}`, st = i === 0 ? ' s="1"' : '';
		if (v == null || v === '') return '';
		return typeof v === 'number' && isFinite(v) ? `<c r="${ref}"${st}><v>${v}</v></c>` : `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(String(v))}</t></is></c>`;
	}).join('')}</row>`).join('');
	const widths = (rows[0] ?? []).map((_, j) => Math.min(60, Math.max(8, ...rows.map((r) => String(r[j] ?? '').length + 2))));
	const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
	return zip([
		['[Content_Types].xml', `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
		['_rels/.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
		['xl/workbook.xml', `${X}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheet.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
		['xl/_rels/workbook.xml.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
		['xl/styles.xml', `${X}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`],
		['xl/worksheets/sheet1.xml', `${X}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${body}</sheetData></worksheet>`]
	]);
}

// ---------- Excel lesen ----------
async function unzip(buf: Uint8Array): Promise<Map<string, Uint8Array>> {
	const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = new Map<string, Uint8Array>();
	let e = buf.length - 22;
	while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
	if (e < 0) throw new Error('Keine Excel-Datei (xlsx).');
	let p = v.getUint32(e + 16, true);
	for (let i = v.getUint16(e + 10, true); i > 0; i--) {
		if (v.getUint32(p, true) !== 0x02014b50) throw new Error('Excel-Datei beschädigt.');
		const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), full = v.getUint32(p + 24, true);
		const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), lo = v.getUint32(p + 42, true);
		const name = dec.decode(buf.subarray(p + 46, p + 46 + nl));
		p += 46 + nl + xl + cl;
		if (!/^xl\/(sharedStrings\.xml|workbook\.xml|worksheets\/sheet\d+\.xml)$/.test(name)) continue;
		if (full > 20_000_000) throw new Error('Excel-Datei zu groß.');
		const start = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true), raw = buf.subarray(start, start + size);
		if (method === 0) out.set(name, raw);
		else if (method === 8) out.set(name, new Uint8Array(await new Response(new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()));
		else throw new Error('Excel-Datei: unbekannte Kompression.');
	}
	return out;
}
const unesc = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (_, n, d, x) => (d ? String.fromCodePoint(+d) : x ? String.fromCodePoint(parseInt(x, 16)) : ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[n]));
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unesc(m[1])).join('');

/** Erstes Blatt als Tabelle aus Text. */
export async function readXlsx(buf: Uint8Array): Promise<string[][]> {
	const files = await unzip(buf);
	const sheetName = [...files.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort()[0];
	if (!sheetName) throw new Error('Excel-Datei ohne Tabellenblatt.');
	const shared = [...dec.decode(files.get('xl/sharedStrings.xml') ?? new Uint8Array()).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]));
	const rows: string[][] = [];
	for (const rm of dec.decode(files.get(sheetName)!).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
		const row: string[] = [];
		for (const cm of rm[1].matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
			const ref = /r="([A-Z]+)\d+"/.exec(cm[1])?.[1] ?? '', type = /t="(\w+)"/.exec(cm[1])?.[1] ?? '';
			let col = 0;
			for (const ch of ref) col = col * 26 + ch.charCodeAt(0) - 64;
			const v = /<v>([\s\S]*?)<\/v>/.exec(cm[2] ?? '')?.[1] ?? '';
			row[Math.max(0, col - 1)] = type === 's' ? shared[+v] ?? '' : type === 'inlineStr' ? texts(cm[2] ?? '') : unesc(v);
		}
		rows.push(Array.from(row, (c) => c ?? ''));
	}
	return rows;
}

export const toBase64 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
export const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
