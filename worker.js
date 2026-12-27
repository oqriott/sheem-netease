/**
 * NetEase for Sheem - plays tracks from NetEase Cloud Music through ncm.squid.wtf.
 * Given a song from Sheem (Deezer id, title, artist), it searches NetEase,
 * picks the same recording, and returns its playable links, best first.
 *
 * The routing and matching below are adapted from the Sheem addon kit
 * (MIT License, Copyright (c) 2026 The Sheem authors), kept inline so this
 * single file is the whole addon and can be read on its own.
 */

const PROTOCOL = 1;
const HEADERS = { 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const reply = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
	status,
	headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': cache }
});

/** Throw this from a handler to answer with a status, e.g. new Failed(401, 'Wrong password'). */
class Failed extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const number = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Read the song Sheem is asking about. */
function wanted(q) {
	return {
		id: q.get('id') || undefined,
		isrc: q.get('isrc')?.toUpperCase() || undefined,
		deezer: q.get('deezer') || undefined,
		title: q.get('title') ?? '',
		artists: q.getAll('artist').filter(Boolean),
		album: q.get('album') || undefined,
		duration: number(q.get('duration')),
		track: number(q.get('track')),
		disc: number(q.get('disc')),
		year: number(q.get('year')),
		explicit: q.has('explicit') ? q.get('explicit') === '1' : undefined
	};
}

/** Turn handlers into a web server: addon({...}).fetch(request) returns a Response. */
function addon({ manifest, stream, cache = {} }) {
	const age = (k, or) => `private, max-age=${cache[k] ?? or}`;
	const routes = {
		manifest: async () => reply({ sheem: PROTOCOL, ...manifest }, 200, age('manifest', 300)),
		stream: async (u) => reply({ streams: (await stream(wanted(u.searchParams))) ?? [] }, 200, age('stream', 0))
	};
	return {
		/** @param {Request} request */
		async fetch(request) {
			if (request.method === 'OPTIONS') {
				return new Response(null, {
					status: 204,
					headers: {
						...HEADERS,
						'access-control-allow-methods': 'GET',
						'access-control-allow-headers': '*',
						'access-control-allow-private-network': 'true',
						'access-control-max-age': '86400'
					}
				});
			}
			if (request.method !== 'GET') return reply({ error: 'Only GET' }, 405);
			const url = new URL(request.url);
			try {
				const last = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
				const route = last === 'manifest.json' ? routes.manifest : last === 'stream' ? routes.stream : null;
				if (route) return await route(url);
				return reply({ error: 'Not found' }, 404);
			} catch (e) {
				if (e instanceof Failed) return reply({ error: e.message }, e.status);
				console.error(e);
				return reply({ error: 'Something went wrong in this addon' }, 500);
			}
		}
	};
}

/* ---- Matching, adapted from the Sheem addon kit (MIT, Copyright (c) 2026 The Sheem authors). ---- */

/** Letters and digits only, no accents, lower case. Works for any script. */
const plain = (s) => (s ?? '')
	.normalize('NFKD')
	.replace(/\p{M}/gu, '')
	.toLowerCase()
	.replace(/&/g, ' and ')
	.replace(/['\p{Pf}`]/gu, '')
	.replace(/[^\p{L}\p{N}]+/gu, ' ')
	.trim();

// Words that make it a different recording, so both sides must agree on them.
const VERSIONS = {
	live: /\blive\b/,
	remix: /\b(re)?mix(ed)?\b/,
	acoustic: /\bacoustic\b/,
	instrumental: /\binstrumental\b/,
	karaoke: /\bkaraoke\b/,
	demo: /\bdemo\b/,
	slowed: /\bslowed\b/,
	sped: /\b(sped|speed) up\b/,
	cover: /\bcover\b/,
	acapella: /\ba ?cappella\b|\bacapella\b/,
	orchestral: /\borchestral\b/
};
const NOISE = new RegExp(
	'\\b(feat|ft|featuring|with|remaster(ed)?|deluxe|expanded|anniversary|explicit|clean|bonus' +
	'|album version|single version|original mix|stereo|mono|from)\\b',
	'i'
);

/** Split a title into its core and what kind of version it is. */
function parse(title) {
	const extra = [];
	let core = (title ?? '').replace(/\s*[([]([^)\]]*)[)\]]/g, (all, inner) => {
		const p = plain(inner);
		if (NOISE.test(inner) || Object.values(VERSIONS).some((r) => r.test(p))) {
			extra.push(inner);
			return ' ';
		}
		return all;
	});
	core = core
		.replace(/\s+-\s+([^-]+)$/, (all, tail) => {
			const p = plain(tail);
			if (NOISE.test(tail) || Object.values(VERSIONS).some((r) => r.test(p))) {
				extra.push(tail);
				return '';
			}
			return all;
		})
		.replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, '');
	const tail = plain(extra.join(' ')).replace(/\boriginal mix\b/, '');
	return {
		core: plain(core) || plain(title),
		versions: Object.keys(VERSIONS).filter((k) => VERSIONS[k].test(tail)).join()
	};
}

const people = (list) => new Set((list ?? [])
	.flatMap((a) => [a, ...a.split(/\s*(?:,|;|\/|&|\bfeat\.?|\bft\.?|\bx\b|\band\b)\s*/i)])
	.map(plain)
	.filter(Boolean));

/**
 * Pick the candidate that is the same recording, or null. An ISRC match wins outright;
 * otherwise title, version, artist and length must all agree.
 */
function match(want, candidates) {
	const code = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
	if (want.isrc) {
		const hit = candidates.find((c) => [c.isrc].flat().some((x) => x && code(x) === code(want.isrc)));
		if (hit) return hit;
	}
	const w = parse(want.title), who = people(want.artists), album = parse(want.album).core;
	let best = null, top = 0;
	for (const c of candidates) {
		const p = parse(c.title);
		if (!w.core || p.core !== w.core || p.versions !== w.versions) continue;
		if (who.size && ![...people(c.artists)].some((a) => who.has(a))) continue;
		const off = want.duration && c.duration ? Math.abs(want.duration - c.duration) : null;
		if (off !== null && off > Math.max(4, want.duration * 0.025)) continue;
		const score = 1
			+ (album && parse(c.album).core === album ? 3 : 0)
			+ (off === null ? 0 : 2 - off / 4)
			+ (plain(c.title) === plain(want.title) ? 1 : 0);
		if (score > top) {
			top = score;
			best = c;
		}
	}
	return best;
}

/* ---- NetEase ---- */

const NCM = 'https://ncm.squid.wtf/api';
const DEEZER = 'https://api.deezer.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// `br` is in bits per second, best first.
const QUALITIES = [['lossless', 999000], ['320', 320000], ['192', 192000], ['128', 128000]];

async function getJson(url, ttl = 600) {
	// `caches` only exists on Workers and other Cache API runtimes. Everywhere else the addon still works, it just does not cache.
	const cache = globalThis.caches?.default;
	const key = new Request(url);
	try {
		const hit = await cache.match(key);
		if (hit) return await hit.json();
	} catch {}
	let res;
	try {
		res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
	} catch {
		throw new Failed(502, 'NetEase did not answer');
	}
	if (!res.ok) throw new Failed(502, `NetEase answered ${res.status}`);
	const body = await res.json();
	if (ttl > 0) {
		try {
			await cache.put(key, new Response(JSON.stringify(body), {
				headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` }
			}));
		} catch {}
	}
	return body;
}

/** Search NetEase songs and shape them as candidates for `match`. */
async function ncmSearch(query, limit = 10) {
	const q = new URLSearchParams({ keywords: query, type: '1', limit: String(limit) });
	const data = await getJson(`${NCM}/search?${q}`, 1800);
	const songs = data?.result?.songs ?? [];
	return songs.map((s) => ({
		id: String(s.id),
		title: s.name ?? '',
		artists: (s.artists ?? []).map((a) => a.name).filter(Boolean),
		album: s.album?.name ?? '',
		duration: Math.round((Number(s.duration) || 0) / 1000)
	}));
}

/** Fill the fields Sheem did not send from the Deezer track. */
async function resolveWant(want) {
	if (!want.deezer) return want;
	const dz = await getJson(`${DEEZER}/track/${encodeURIComponent(want.deezer)}`, 3600).catch(() => null);
	if (!dz || dz.error) return want;
	return {
		...want,
		title: want.title || dz.title || '',
		artists: want.artists?.length ? want.artists : [dz.artist?.name].filter(Boolean),
		album: want.album || dz.album?.title,
		duration: want.duration || dz.duration,
		isrc: want.isrc || dz.isrc
	};
}

/** Find the NetEase song that is the same recording, or null. */
async function findSong(want) {
	const title = parse(want.title).core;
	if (!title) return null;
	const queries = [[title, want.artists?.[0]].filter(Boolean).join(' '), title];
	for (const query of [...new Set(queries)]) {
		const found = match(want, await ncmSearch(query));
		if (found) return found;
	}
	return null;
}

/** Every playable link for a NetEase song id, best quality first. */
async function streamLinks(id) {
	const rows = await Promise.all(QUALITIES.map(async ([quality, br]) => {
		const data = await getJson(`${NCM}/song/url?id=${encodeURIComponent(id)}&br=${br}`, 300).catch(() => null);
		return { quality, row: data?.data?.[0] };
	}));
	const out = [], seen = new Set(), now = Math.floor(Date.now() / 1000);
	for (const { quality, row } of rows) {
		const url = row?.url;
		if (!url || row.freeTrialInfo) continue; // no stream, or only a short trial
		const https = url.replace(/^http:\/\//, 'https:/' + '/');
		if (seen.has(https)) continue;
		seen.add(https);
		out.push({
			url: https,
			format: (row.type || (https.includes('.flac') ? 'flac' : 'mp3')).toLowerCase(),
			bitrate: Math.round((Number(row.br) || Number(quality) * 1000 || 0) / 1000) || undefined,
			expires: now + (Number(row.expi) || 1200) - 60 // stop 60 s before the link dies
		});
	}
	// End with an MP3 so every browser can play the song.
	out.sort((a, b) => (a.format === 'mp3') - (b.format === 'mp3') || (b.bitrate ?? 0) - (a.bitrate ?? 0));
	return out.slice(0, 10);
}

export default addon({
	manifest: {
		id: 'com.example.netease',
		name: 'NetEase',
		version: '1.0.0',
		description: 'Play songs from NetEase Cloud Music, matched by Deezer track',
		resources: ['stream']
	},
	async stream(want) {
		// Fill gaps from the Deezer track first, so a bare Deezer id still finds a song.
		const w = await resolveWant(want);
		if (!w.title) return [];
		const song = await findSong(w);
		if (!song) return [];
		return streamLinks(song.id);
	}
});
