function retryDelay(attempt) {
	return Math.min(1000 * 2 ** attempt, 8000);
}
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
function joinUrl(base, path) {
	return `${String(base).replace(/\/$/, '')}/${String(path).replace(/^\//, '')}`;
}
function encodeQuery(params) {
	return Object.keys(params)
		.map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
		.join('&');
}
function parseAuthHeader(header) {
	return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
}
function bearer(token) {
	return { Authorization: `Bearer ${token}` };
}
function jsonHeaders() {
	return { 'content-type': 'application/json', accept: 'application/json' };
}
function mergeHeaders(left, right) {
	return Object.assign({}, left, right);
}
function isRetryable(status) {
	return status === 408 || status === 429 || status >= 500;
}
function formatError(status, body) {
	return `http ${status}${body ? ` ${body}` : ''}`;
}
function redactToken(token) {
	return token.length <= 4 ? '…' : `${token.slice(0, 4)}…`;
}
function cloneInit(init) {
	return { method: init.method, headers: mergeHeaders({}, init.headers), body: init.body };
}
function defaultTimeout(ms) {
	return ms == null ? 10000 : ms;
}
function parsePath(url) {
	const at = url.indexOf('?');
	return at === -1 ? url : url.slice(0, at);
}
function normalizeStatus(status) {
	return status | 0;
}
function emptyBody() {
	return undefined;
}
function methodOf(verb) {
	return String(verb || 'GET').toUpperCase();
}
async function retry(run, attempts) {
	let last;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			last = error;
			if (attempt + 1 >= attempts) break;
			await sleep(retryDelay(attempt));
		}
	}
	throw last;
}
async function readError(response) {
	const text = await response.text();
	throw new Error(formatError(response.status, text));
}
async function readJson(response) {
	return response.json();
}
async function readEnvelope(response) {
	if (!response.ok) await readError(response);
	return readJson(response);
}
async function send(url, init) {
	const response = await fetch(url, init);
	return readEnvelope(response);
}
async function request(method, path, body) {
	const data = await send(joinUrl('/api', path), {
		method: methodOf(method),
		headers: mergeHeaders(jsonHeaders(), bearer(globalThis.__token ?? '')),
		body: body == null ? emptyBody() : JSON.stringify(body),
	});
	return { data, error: null };
}
async function post(path, body) {
	return request('POST', path, body);
}

export const client = {
	request,
	post,
	readJson,
	retry,
	encodeQuery,
	parseAuthHeader,
	redactToken,
	cloneInit,
	defaultTimeout,
	parsePath,
	normalizeStatus,
	isRetryable,
};
