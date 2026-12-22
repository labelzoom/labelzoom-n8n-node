import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INode,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

/**
 * Every rule in this file comes from `labelzoom-sdk/docs/API_CONTRACT.md`, which
 * is the normative wire contract all LabelZoom clients share. The rule ids in the
 * comments (A3, B2, C2, …) refer to it. Please don't "simplify" any of them away
 * — each one exists because the obvious alternative fails in production.
 */

export const DEFAULT_BASE_URL = 'https://api.labelzoom.com';

/** Rule F2: 3 attempts total by default — the initial call plus two retries. */
const DEFAULT_MAX_RETRIES = 2;

type RequestContext = IExecuteFunctions | ILoadOptionsFunctions;

export interface LabelZoomResponse {
	statusCode: number;
	headers: Record<string, unknown>;
	/** Raw response bytes. Authoritative for every target — see decodeIfTextual(). */
	body: Buffer;
}

export interface LabelZoomRequest {
	method: IHttpRequestMethods;
	/** Path only, e.g. `/api/v2/convert/zpl/to/pdf`. */
	path: string;
	/** Serialized straight into `?params=<encoded JSON>`; omitted when undefined. */
	params?: string;
	/** Extra query parameters that are NOT part of the params JSON (e.g. sourceFormat). */
	query?: Record<string, string>;
	body?: Buffer | string;
	contentType?: string;
	headers?: Record<string, string>;
	/**
	 * The `Accept` header. Convert calls leave it unset and send rule B2's
	 * wildcard; every print and management call sends `application/json`, because
	 * every success response there is JSON (rule P1).
	 */
	accept?: string;
	/**
	 * Fail loudly when no credential is configured, instead of falling back to an
	 * anonymous request.
	 *
	 * Only plain conversion has an anonymous mode. Everything else is
	 * account-scoped — a template belongs to an account, a print job goes to *your*
	 * printer — so an anonymous call there can only ever come back 401, and the
	 * user would be left staring at a server error caused by a missing local
	 * setting.
	 */
	requireAuth?: boolean;
}

/** Which credential the node uses, from its Authentication parameter. */
export type AuthenticationMode = 'apiKey' | 'oAuth2';

function credentialNameOf(mode: AuthenticationMode): string {
	return mode === 'oAuth2' ? 'labelZoomOAuth2Api' : 'labelZoomApi';
}

export function authenticationModeOf(ctx: RequestContext): AuthenticationMode {
	// Before version 3 the node had no Authentication parameter, only the API key.
	const fallback: AuthenticationMode = ctx.getNode().typeVersion >= 3 ? 'oAuth2' : 'apiKey';
	const mode = (ctx as IExecuteFunctions).getNodeParameter('authentication', 0, fallback);
	return mode === 'oAuth2' ? 'oAuth2' : 'apiKey';
}

interface LabelZoomCredentials {
	apiKey?: string;
	baseUrl?: string;
	maxRetries?: number;
}

/**
 * Resolve the configured credential, or `undefined` when the node is running
 * anonymously.
 *
 * Rule G1: constructing a client without a credential must work — anonymous
 * callers get the free tier (watermarked, first label only, 1 MB body cap). The
 * node declares its credentials as optional for exactly this reason, and
 * `getCredentials` throws rather than returning undefined when none is set.
 *
 * It throws for a credential that IS set but can't be read, too. That one must
 * surface: going out anonymously would watermark a paying customer's labels.
 */
export async function getCredentialsIfAny(
	ctx: RequestContext,
	mode: AuthenticationMode = authenticationModeOf(ctx),
): Promise<LabelZoomCredentials | undefined> {
	const name = credentialNameOf(mode);
	try {
		return (await ctx.getCredentials(name)) as LabelZoomCredentials;
	} catch (error) {
		const node = ctx.getNode();
		if (node.credentials?.[name] !== undefined) {
			throw new NodeOperationError(node, error as Error, {
				message: 'Could not read the LabelZoom credential on this node',
				description: (error as Error).message,
			});
		}
		return undefined;
	}
}

/** Rule A3: trailing slashes are normalized away; a path prefix is preserved. */
export function normalizeBaseUrl(baseUrl?: string): string {
	const trimmed = (baseUrl ?? '').trim();
	if (trimmed === '') return DEFAULT_BASE_URL;
	return trimmed.replace(/\/+$/, '');
}

function buildUrl(baseUrl: string, request: LabelZoomRequest): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(request.query ?? {})) {
		parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
	}
	// Rule C2: all conversion options travel in exactly one `params` query
	// parameter holding URL-encoded JSON. Never dot-notation — the server accepts
	// both forms, `data` included, and lets dot notation win where both set an
	// option, so one JSON value keeps every option in one place. Rule C7: when
	// nothing is set there is no query string at all.
	if (request.params !== undefined) {
		parts.push(`params=${encodeURIComponent(request.params)}`);
	}
	const query = parts.length > 0 ? `?${parts.join('&')}` : '';
	return `${baseUrl}${request.path}${query}`;
}

/** Rule F1: retry 429, 5xx and transport failures. Nothing else, ever. */
function isRetryableStatus(status: number): boolean {
	return status === 429 || status >= 500;
}

function retryDelayMs(attempt: number, retryAfterHeader: unknown): number {
	// Rule F2: exponential backoff with full jitter, 1s / 2s / 4s.
	const base = 2 ** attempt * 1000;
	const jittered = Math.random() * base;
	const retryAfterSeconds = Number(retryAfterHeader);
	// Honor Retry-After when it asks for longer than our own backoff. The gateway
	// sends `Retry-After: 60` on a rate limit; ignoring it just burns the budget.
	if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds * 1000 > jittered) {
		return retryAfterSeconds * 1000;
	}
	return jittered;
}

function headerValue(headers: Record<string, unknown>, name: string): string | undefined {
	// Rule D2: header lookup is case-insensitive. The gateway sets
	// `X-LZ-Request-Id`; CORS exposes it spelled `X-LZ-Request-ID`.
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			return Array.isArray(value) ? String(value[0]) : String(value);
		}
	}
	return undefined;
}

export function requestIdOf(response: LabelZoomResponse): string | undefined {
	return headerValue(response.headers, 'x-lz-request-id');
}

export function contentTypeOf(response: LabelZoomResponse): string | undefined {
	return headerValue(response.headers, 'content-type');
}

export function retryAfterSecondsOf(response: LabelZoomResponse): number | undefined {
	const seconds = Number(headerValue(response.headers, 'retry-after'));
	return Number.isFinite(seconds) ? seconds : undefined;
}

/**
 * Rule D1: decode text using the charset the response declares, not a hardcoded
 * UTF-8.
 *
 * The engine emits ISO-8859-1 for some label sources, and a single accented
 * character in a latin-1 body decoded as UTF-8 becomes U+FFFD — a silently
 * corrupted label rather than an error. The bytes remain authoritative either
 * way; this only affects the convenience `text` field.
 */
export function decodeText(response: LabelZoomResponse): string {
	const charset = /charset=([^;\s]+)/i.exec(contentTypeOf(response) ?? '')?.[1];
	if (charset === undefined || /^utf-?8$/i.test(charset)) return response.body.toString('utf8');
	try {
		return new TextDecoder(charset.replace(/^"|"$/g, '')).decode(response.body);
	} catch {
		// An unknown label is not worth failing a conversion over.
		return response.body.toString('utf8');
	}
}

/**
 * Rule E2: message extraction order is JSON `.message`, then the raw body
 * truncated to 512 characters, then the HTTP reason phrase.
 *
 * Three different error bodies exist in this system and all three land here: the
 * gateway's `{ message }`, the gateway rate limiter's `{ error }` (deliberately
 * NOT special-cased — it falls through to the raw body), and Spring's
 * `{ timestamp, status, error, message, path }`.
 */
function extractMessage(response: LabelZoomResponse): string {
	const text = decodeText(response).trim();
	if (text !== '') {
		try {
			const parsed = JSON.parse(text) as JsonObject;
			if (typeof parsed?.message === 'string' && parsed.message !== '') return parsed.message;
		} catch {
			/* not JSON — fall through to the raw body */
		}
		return text.length > 512 ? `${text.slice(0, 512)}…` : text;
	}
	return `LabelZoom request failed with status ${response.statusCode}`;
}

/**
 * Rule E3: the machine-readable `code` of a problem+json body, such as
 * `daily_job_limit_reached` or `idempotency_key_reused`. Null when the body has
 * none: older error bodies, and every error from outside the API.
 */
function errorCodeOf(body: JsonObject | undefined): string | null {
	return typeof body?.code === 'string' && body.code !== '' ? body.code : null;
}

/** The daily print job limit. Rule F5: never retried, whatever Retry-After says. */
export const DAILY_JOB_LIMIT_CODE = 'daily_job_limit_reached';

function isDailyJobLimit(response: LabelZoomResponse): boolean {
	return response.statusCode === 429 && errorCodeOf(parsedBody(response)) === DAILY_JOB_LIMIT_CODE;
}

function parsedBody(response: LabelZoomResponse): JsonObject | undefined {
	try {
		return JSON.parse(decodeText(response)) as JsonObject;
	} catch {
		return undefined;
	}
}

const RECONNECT_HINT = 'Open the LabelZoom credential and connect your account again.';

/** n8n wraps a failed request in a NodeApiError and keeps the original error as its cause. */
function rootCauseOf(error: unknown): Error {
	const { cause } = error as Error;
	return cause instanceof Error ? cause : (error as Error);
}

/**
 * Classify what n8n threw from an OAuth2 request, where a 401 throws so that n8n can refresh the
 * token and try once more (see `ignoreHttpStatusErrors` below).
 *
 * Returns the final 401 as a response, `'transport'` for a failure worth retrying, or
 * `'credential'` when the account isn't connected or can't be refreshed.
 */
function classifyOAuthFailure(error: unknown): LabelZoomResponse | 'transport' | 'credential' {
	const root = rootCauseOf(error) as {
		code?: unknown;
		response?: { status?: number; headers?: Record<string, unknown>; data?: unknown };
	};
	if (root.response?.status === 401) {
		const data = root.response.data;
		return {
			statusCode: 401,
			headers: root.response.headers ?? {},
			body: Buffer.isBuffer(data)
				? data
				: data instanceof ArrayBuffer
					? Buffer.from(data)
					: Buffer.from(typeof data === 'string' ? data : ''),
		};
	}
	// Network errors carry a code, such as ECONNRESET, or are fetch's TypeError. EAUTH is the
	// token endpoint refusing the refresh; n8n's own "not connected" errors have no code.
	if (root instanceof TypeError) return 'transport';
	return typeof root.code === 'string' && root.code !== 'EAUTH' ? 'transport' : 'credential';
}

/** Turn a non-2xx LabelZoom response into the richest NodeApiError we can. */
export function toNodeApiError(
	node: INode,
	response: LabelZoomResponse,
	mode: AuthenticationMode = 'apiKey',
): NodeApiError {
	const message = extractMessage(response);
	const body = parsedBody(response);
	const requestId = requestIdOf(response);

	const hints: string[] = [];
	// Rule E5: a 403 mentioning a paid feature is the single most common
	// anonymous-tier failure ("JSON export is a paid feature"). Say so plainly
	// rather than leaving the user to read a bare 403.
	if (response.statusCode === 403 && /paid feature/i.test(message)) {
		hints.push('This conversion path requires a paid LabelZoom plan.');
	}
	if (response.statusCode === 403 && /scope/i.test(message)) {
		hints.push(
			mode === 'oAuth2'
				? 'Reconnect the LabelZoom credential and allow the permission this operation needs.'
				: 'Create a new API key with the required scope in your LabelZoom dashboard.',
		);
	}
	if (response.statusCode === 413) {
		hints.push('Bodies over 1 MB require a Pro plan or above.');
	}
	if (response.statusCode === 401) {
		hints.push(
			mode === 'oAuth2'
				? RECONNECT_HINT
				: 'Check the API key on the LabelZoom credential.',
		);
	}
	// The 422 from a template print carries which fields were missing, per row.
	if (Array.isArray(body?.problems)) {
		hints.push(`Missing merge fields: ${JSON.stringify(body.problems)}`);
	}
	const code = errorCodeOf(body);
	const retryAfterSeconds = retryAfterSecondsOf(response);
	if (response.statusCode === 429 && code === DAILY_JOB_LIMIT_CODE) {
		hints.push(
			retryAfterSeconds !== undefined
				? `The daily print job limit is reached — retry after ${retryAfterSeconds} seconds, when it resets.`
				: 'The daily print job limit is reached. It resets at midnight UTC.',
		);
	} else if (response.statusCode === 429 && retryAfterSeconds !== undefined) {
		hints.push(`Rate limited — retry after ${retryAfterSeconds} seconds.`);
	}
	if (code !== null) hints.push(`Error code: ${code}.`);
	if (requestId !== undefined) {
		hints.push(`LabelZoom request ID: ${requestId} (quote this to support).`);
	}

	// The status goes last so it always wins: NodeApiError infers httpCode from
	// this object, and a body without a `status` field (an empty 406, an HTML 502)
	// would otherwise leave the error with no status code at all.
	const error = new NodeApiError(
		node,
		{ ...(body ?? {}), message, status: response.statusCode } as JsonObject,
		{
			message,
			httpCode: String(response.statusCode),
			description: hints.length > 0 ? hints.join(' ') : undefined,
		},
	);
	// Kept where code can branch on it as well as in the description a person reads.
	error.context.code = code;
	return error;
}

/**
 * Issue one LabelZoom request, with the contract's headers, retry policy and
 * error shape. Always returns raw bytes — callers decide whether decoding them to
 * a string is safe (it usually isn't).
 */
export async function labelZoomRequest(
	this: RequestContext,
	request: LabelZoomRequest,
): Promise<LabelZoomResponse> {
	const mode = authenticationModeOf(this);
	const credentials = await getCredentialsIfAny(this, mode);
	// The OAuth2 credential has no base URL: its token is only good at the address that issued it.
	const baseUrl = normalizeBaseUrl(credentials?.baseUrl);
	const url = buildUrl(baseUrl, request);
	const isAuthenticated =
		mode === 'oAuth2'
			? credentials !== undefined
			: typeof credentials?.apiKey === 'string' && credentials.apiKey.trim() !== '';

	if (request.requireAuth === true && !isAuthenticated) {
		const reason =
			'Printers and Print Templates belong to your account, so they cannot be used anonymously.';
		throw new NodeOperationError(
			this.getNode(),
			mode === 'oAuth2'
				? 'This operation needs a LabelZoom account'
				: 'This operation needs a LabelZoom API key',
			{
				description:
					mode === 'oAuth2'
						? `${reason} Add a LabelZoom OAuth2 API credential to this node and connect your account.`
						: `${reason} Add a LabelZoom API credential to this node — the key needs the "print" scope for printing (which also grants convert).`,
			},
		);
	}

	const headers: Record<string, string> = {
		// Rule B2: ALWAYS `*/*`, never the target's media type and never a q-value.
		// One value covers all sixteen targets. The API also accepts the target's
		// exact media type or a wildcard subtype; only a type it never returns is a 406.
		Accept: request.accept ?? '*/*',
		// Rule B4: must not begin `LabelZoomStudio/` — the server parses that
		// prefix and silently forces pdf.conversionMode = NATIVE.
		'User-Agent': 'labelzoom-n8n-node (n8n)',
		...(request.contentType !== undefined ? { 'Content-Type': request.contentType } : {}),
		...(request.headers ?? {}),
	};

	const options: IHttpRequestOptions = {
		method: request.method,
		url,
		headers,
		body: request.body,
		// Raw bytes in, raw bytes out. Five of the thirteen targets are binary, and
		// the printer languages other than ZPL can inline binary payloads.
		encoding: 'arraybuffer',
		returnFullResponse: true,
		// We classify statuses ourselves so retry and error extraction can see the
		// body and the Retry-After header. The exception is an OAuth2 401: n8n refreshes an
		// expired token only when the request throws one, and access tokens last an hour.
		ignoreHttpStatusErrors:
			mode === 'oAuth2' && isAuthenticated ? { ignore: true, except: [401] } : true,
		json: false,
	};

	// Rule F3: a budget of 0 disables retry entirely.
	const maxRetries =
		typeof credentials?.maxRetries === 'number' && credentials.maxRetries >= 0
			? credentials.maxRetries
			: DEFAULT_MAX_RETRIES;

	let lastResponse: LabelZoomResponse | undefined;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		let raw: { statusCode: number; headers: Record<string, unknown>; body: unknown };
		try {
			raw = (isAuthenticated
				? await this.helpers.httpRequestWithAuthentication.call(
						this,
						credentialNameOf(mode),
						options,
					)
				: await this.helpers.httpRequest(options)) as typeof raw;
		} catch (error) {
			if (mode === 'oAuth2' && isAuthenticated) {
				const failure = classifyOAuthFailure(error);
				if (failure === 'credential') {
					throw new NodeOperationError(
						this.getNode(),
						'Could not sign in to LabelZoom with this credential',
						{ description: `${RECONNECT_HINT} n8n reported: ${rootCauseOf(error).message}` },
					);
				}
				if (failure !== 'transport') throw toNodeApiError(this.getNode(), failure, mode);
			}
			// Transport failure (DNS, connection reset, timeout) — retryable.
			if (attempt < maxRetries) {
				await sleep(retryDelayMs(attempt, undefined));
				continue;
			}
			throw new NodeApiError(this.getNode(), error as JsonObject, {
				message: 'Could not reach the LabelZoom API',
			});
		}

		lastResponse = {
			statusCode: raw.statusCode,
			headers: raw.headers ?? {},
			body: Buffer.isBuffer(raw.body)
				? raw.body
				: Buffer.from(raw.body as ArrayBuffer | string as never),
		};

		if (lastResponse.statusCode < 400) return lastResponse;

		// Never retry an auth failure. Repeated authentication failures are rate
		// limited by source IP, so hammering a bad credential does not just fail
		// this workflow — it can lock out every other workflow on the same host.
		// Rule F5: the daily print limit resets at midnight UTC, so a retry inside
		// this call can only fail again and spend the retry budget doing it.
		if (
			!isRetryableStatus(lastResponse.statusCode) ||
			isDailyJobLimit(lastResponse) ||
			attempt === maxRetries
		) {
			throw toNodeApiError(this.getNode(), lastResponse, mode);
		}

		await sleep(retryDelayMs(attempt, headerValue(lastResponse.headers, 'retry-after')));
	}

	/* istanbul ignore next — the loop always returns or throws. */
	throw toNodeApiError(this.getNode(), lastResponse!, mode);
}

/** Convenience wrapper for the JSON management endpoints (printers, templates, jobs). */
export async function labelZoomJsonRequest(
	this: RequestContext,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject | IDataObject[],
	query?: Record<string, string>,
	headers?: Record<string, string>,
): Promise<JsonObject> {
	const response = await labelZoomRequest.call(this, {
		method,
		path,
		query,
		headers,
		accept: 'application/json',
		// Every JSON endpoint this wrapper serves — printers, jobs, templates — is
		// account-scoped, so none of them has an anonymous mode.
		requireAuth: true,
		...(body === undefined
			? {}
			: { body: JSON.stringify(body), contentType: 'application/json' }),
	});
	const text = response.body.toString('utf8');
	if (text.trim() === '') return {};
	try {
		return JSON.parse(text) as JsonObject;
	} catch {
		throw new NodeOperationError(
			this.getNode(),
			`Expected JSON from ${path} but got: ${text.slice(0, 200)}`,
		);
	}
}
