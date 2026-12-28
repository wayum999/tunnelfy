// Run with: node --test site/worker.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from './worker.js';

const SIZE = 1000;
const FILE = Uint8Array.from({ length: SIZE }, (_, i) => i % 251);
const ETAG = '"abc123"';
const URL_ = 'https://tunnelfy.app/assets/quick-tunnel.mp4';

// Behaves like Workers static assets: ignores Range (and drops Cache-Control when it sees one).
function fakeAssets({ etag = ETAG, respond } = {}) {
	return {
		async fetch(request) {
			if (respond) {
				return respond();
			}
			const headers = { 'Content-Type': 'video/mp4', ETag: etag, 'X-From-Headers-File': 'kept' };
			if (!request.headers.has('Range')) {
				headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
			}
			return new Response(request.method === 'HEAD' ? null : FILE, { headers });
		},
	};
}

function send(headers = {}, { method = 'GET', url = URL_, assets } = {}) {
	return worker.fetch(new Request(url, { method, headers }), { ASSETS: fakeAssets(assets) });
}

const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer());

function assertKeptHeaders(response) {
	assert.equal(response.headers.get('Content-Type'), 'video/mp4');
	assert.equal(response.headers.get('ETag'), ETAG);
	assert.equal(response.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
	assert.equal(response.headers.get('X-From-Headers-File'), 'kept');
	assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
}

async function assertPartial(response, start, end) {
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${end}/${SIZE}`);
	assert.equal(response.headers.get('Content-Length'), String(end - start + 1));
	assert.deepEqual(await bytesOf(response), FILE.slice(start, end + 1));
	assertKeptHeaders(response);
}

async function assertFull(response) {
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Range'), null);
	assert.deepEqual(await bytesOf(response), FILE);
	assertKeptHeaders(response);
}

for (const [range, start, end] of [
	['bytes=0-99', 0, 99],
	['bytes=100-', 100, 999],
	['bytes=-100', 900, 999],
	['bytes=0-1', 0, 1],
	['bytes=999-999', 999, 999],
	['bytes=900-5000', 900, 999],
	['bytes=-5000', 0, 999],
]) {
	test(`${range} returns bytes ${start}-${end}`, async () => {
		await assertPartial(await send({ Range: range }), start, end);
	});
}

for (const range of ['bytes=1000-', 'bytes=5000-6000', 'bytes=-0']) {
	test(`${range} is not satisfiable`, async () => {
		const response = await send({ Range: range });
		assert.equal(response.status, 416);
		assert.equal(response.headers.get('Content-Range'), `bytes */${SIZE}`);
		assert.equal((await bytesOf(response)).length, 0);
	});
}

for (const range of [undefined, 'bytes=-', 'bytes=abc', 'bytes=5-2', 'items=0-1', 'bytes=0-1,5-6']) {
	test(`Range ${range ?? '(none)'} returns the full file`, async () => {
		await assertFull(await send(range ? { Range: range } : {}));
	});
}

test('a matching If-Range returns the range', async () => {
	await assertPartial(await send({ Range: 'bytes=0-9', 'If-Range': ETAG }), 0, 9);
});

test('a different If-Range returns the full file', async () => {
	await assertFull(await send({ Range: 'bytes=0-9', 'If-Range': '"other"' }));
});

test('a weak ETag never satisfies If-Range', async () => {
	const response = await send({ Range: 'bytes=0-9', 'If-Range': 'W/"abc123"' }, { assets: { etag: 'W/"abc123"' } });
	assert.equal(response.status, 200);
});

test('HEAD has no body, even with a Range', async () => {
	const response = await send({ Range: 'bytes=0-99' }, { method: 'HEAD' });
	assert.equal(response.status, 200);
	assert.equal(response.body, null);
	assertKeptHeaders(response);
});

for (const status of [304, 404]) {
	test(`a ${status} from the assets passes through unchanged`, async () => {
		const original = new Response(status === 304 ? null : 'not found', { status, headers: { ETag: ETAG } });
		const response = await send({ Range: 'bytes=0-99' }, { assets: { respond: () => original } });
		assert.equal(response, original);
		assert.equal(response.headers.get('Accept-Ranges'), null);
	});
}

test('workers.dev addresses are kept out of search', async () => {
	const url = 'https://tunnelfy-website.example.workers.dev/assets/quick-tunnel.mp4';
	for (const headers of [{}, { Range: 'bytes=0-1' }]) {
		const response = await send(headers, { url });
		assert.equal(response.headers.get('X-Robots-Tag'), 'noindex');
	}
	assert.equal((await send()).headers.get('X-Robots-Tag'), null);
});
