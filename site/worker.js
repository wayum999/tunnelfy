// Static assets answer a Range request with the whole file, and Safari needs
// byte ranges to play video. wrangler.jsonc routes only the video through here.
// https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/

export default {
	async fetch(request, env) {
		// Fetch without Range: with it, assets leave out their Cache-Control.
		const assetRequestHeaders = new Headers(request.headers);
		assetRequestHeaders.delete('Range');
		const asset = await env.ASSETS.fetch(new Request(request, { headers: assetRequestHeaders }));
		if (asset.status !== 200) {
			return asset;
		}

		const headers = new Headers(asset.headers);
		headers.set('Accept-Ranges', 'bytes');
		// Same rule as public/_headers, which may not reach a Worker's response.
		if (new URL(request.url).hostname.endsWith('.workers.dev')) {
			headers.set('X-Robots-Tag', 'noindex');
		}

		if (request.method === 'HEAD') {
			return new Response(null, { headers });
		}

		const range = parseRange(request.headers.get('Range'));
		if (!range || !ifRangeMatches(request.headers.get('If-Range'), headers.get('ETag'))) {
			return new Response(asset.body, { headers });
		}

		const bytes = await asset.arrayBuffer();
		const size = bytes.byteLength;
		const isSuffix = range.first === null;
		const start = isSuffix ? Math.max(size - range.last, 0) : range.first;
		const end = isSuffix || range.last === null ? size - 1 : Math.min(range.last, size - 1);

		if (start >= size) {
			return new Response(null, {
				status: 416,
				headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}` },
			});
		}

		headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
		headers.set('Content-Length', String(end - start + 1));
		return new Response(bytes.slice(start, end + 1), { status: 206, headers });
	},
};

// One range only. Anything else is ignored, so the full file is sent.
function parseRange(header) {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '');
	if (!match || (match[1] === '' && match[2] === '')) {
		return null;
	}
	const first = match[1] === '' ? null : Number(match[1]);
	const last = match[2] === '' ? null : Number(match[2]);
	if (first !== null && last !== null && last < first) {
		return null;
	}
	return { first, last };
}

// If-Range needs a strong match: a weak ETag (W/...) never qualifies.
function ifRangeMatches(ifRange, etag) {
	return ifRange === null || (ifRange === etag && !ifRange.startsWith('W/'));
}
