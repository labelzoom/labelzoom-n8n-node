import type { IExecuteFunctions, ILoadOptionsFunctions, INode, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

/**
 * A minimal stand-in for n8n's execution context.
 *
 * It emulates only what this node actually touches, and it emulates it the way
 * n8n does — most importantly `httpRequestWithAuthentication`, which applies the
 * credential's `authenticate` block. That is what makes an assertion about the
 * Authorization header meaningful here rather than circular.
 */

export interface RecordedRequest {
	method: string;
	url: URL;
	/** Lower-cased header names, matching how the conformance fixtures spell them. */
	headers: Record<string, string>;
	bodyText: string;
}

export interface ScriptedResponse {
	status: number;
	headers?: Record<string, string>;
	bodyText?: string;
	bodyBase64?: string;
	bodyTextRepeat?: [string, number];
	transportError?: string;
}

export interface HarnessOptions {
	parameters?: Record<string, unknown>;
	/** Omit entirely to run anonymously (no credential configured on the node). */
	credentials?: { apiKey?: string; baseUrl?: string; maxRetries?: number };
	/**
	 * Connect the OAuth2 credential, and select it with `parameters.authentication`.
	 * `refresh` is what n8n gets when it refreshes after a thrown 401.
	 */
	oauth?: { accessToken?: string; maxRetries?: number; refresh?: 'ok' | 'revoked' };
	/** The credential is selected on the node, but n8n can't read it. */
	unreadableCredential?: string;
	typeVersion?: number;
	binary?: Record<string, { data: Buffer; mimeType?: string; fileName?: string }>;
	responses?: ScriptedResponse[];
	items?: number;
	continueOnFail?: boolean;
}

export interface Harness {
	ctx: IExecuteFunctions & ILoadOptionsFunctions;
	requests: RecordedRequest[];
	sleeps: number[];
}

const NODE: INode = {
	id: 'test-node',
	name: 'LabelZoom',
	type: 'n8n-nodes-labelzoom.labelZoom',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

function bodyToText(body: unknown): string {
	if (body === undefined || body === null) return '';
	if (Buffer.isBuffer(body)) return body.toString('utf8');
	if (typeof body === 'string') return body;
	if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
	return String(body);
}

function responseBody(scripted: ScriptedResponse): Buffer {
	if (scripted.bodyBase64 !== undefined) return Buffer.from(scripted.bodyBase64, 'base64');
	if (scripted.bodyTextRepeat !== undefined) {
		return Buffer.from(scripted.bodyTextRepeat[0].repeat(scripted.bodyTextRepeat[1]), 'utf8');
	}
	return Buffer.from(scripted.bodyText ?? '', 'utf8');
}

export function makeHarness(options: HarnessOptions = {}): Harness {
	const requests: RecordedRequest[] = [];
	const sleeps: number[] = [];
	const script = options.responses ?? [];
	let responseIndex = 0;

	const record = (requestOptions: Record<string, unknown>, extraHeaders: Record<string, string>) => {
		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries({
			...((requestOptions.headers ?? {}) as Record<string, string>),
			...extraHeaders,
		})) {
			headers[key.toLowerCase()] = String(value);
		}
		requests.push({
			method: String(requestOptions.method ?? 'GET'),
			url: new URL(String(requestOptions.url)),
			headers,
			bodyText: bodyToText(requestOptions.body),
		});

		const scripted = script[responseIndex++];
		if (scripted === undefined) {
			throw new Error(
				`Unexpected request to ${String(requestOptions.url)}; no more responses are scripted.`,
			);
		}
		if (scripted.transportError !== undefined) {
			throw new TypeError(`fetch failed: ${scripted.transportError}`);
		}
		return {
			statusCode: scripted.status,
			headers: scripted.headers ?? {},
			body: responseBody(scripted),
		};
	};

	const httpRequest = async (requestOptions: Record<string, unknown>) => record(requestOptions, {});

	// Mirrors n8n's requestOAuth2: sign, and on a THROWN 401 refresh and resend once. A 401 the
	// request options ignore never throws, so n8n returns it without refreshing. Every failure
	// comes out wrapped in a NodeApiError whose cause is the original error.
	const oauthRequest = async (requestOptions: Record<string, unknown>) => {
		const ignore = requestOptions.ignoreHttpStatusErrors as boolean | { except: number[] };
		const send = (token: string) => {
			const response = record(requestOptions, { Authorization: `Bearer ${token}` });
			if (typeof ignore === 'object' && ignore.except.includes(response.statusCode)) {
				throw Object.assign(new Error(`Request failed with status ${response.statusCode}`), {
					code: 'ERR_BAD_REQUEST',
					response: { status: response.statusCode, headers: response.headers, data: response.body },
				});
			}
			return response;
		};
		try {
			if (options.oauth?.accessToken === undefined) throw new Error('OAuth credentials not connected');
			const { accessToken, refresh } = options.oauth;
			return await Promise.resolve()
				.then(() => send(accessToken))
				.catch((error: { response?: { status: number } }) => {
					if (error.response?.status !== 401) return Promise.reject(error);
					if (refresh === 'revoked') {
						throw new NodeOperationError(
							NODE,
							'The credential "LabelZoom" needs to be reconnected.',
						);
					}
					return send('refreshed-token');
				});
		} catch (error) {
			throw new NodeApiError(NODE, error as JsonObject);
		}
	};

	// n8n applies the credential's `authenticate` block here. LabelZoomApi declares
	// `Authorization: Bearer {{$credentials.apiKey}}`, so that is what we add.
	const httpRequestWithAuthentication = async (
		credentialType: string,
		requestOptions: Record<string, unknown>,
	) => {
		if (credentialType === 'labelZoomOAuth2Api') return await oauthRequest(requestOptions);
		const apiKey = options.credentials?.apiKey ?? '';
		return record(requestOptions, apiKey === '' ? {} : { Authorization: `Bearer ${apiKey}` });
	};

	const ctx = {
		getNode: () => ({
			...NODE,
			typeVersion: options.typeVersion ?? NODE.typeVersion,
			...(options.unreadableCredential === undefined
				? {}
				: { credentials: { [options.unreadableCredential]: { id: '1', name: 'LabelZoom' } } }),
		}),
		continueOnFail: () => options.continueOnFail ?? false,
		getInputData: () => Array.from({ length: options.items ?? 1 }, () => ({ json: {} })),
		getCredentials: async (name: string) => {
			if (options.unreadableCredential === name) throw new Error('Credentials could not be decrypted');
			if (name === 'labelZoomOAuth2Api' && options.oauth !== undefined) return options.oauth;
			if (name !== 'labelZoomApi') {
				throw new Error(`Node does not have any credentials of type "${name}" set`);
			}
			if (options.credentials === undefined) {
				throw new Error(`Node does not have any credentials of type "${name}" set`);
			}
			return options.credentials;
		},
		getNodeParameter: (
			name: string,
			_itemIndex: number,
			fallback?: unknown,
			extra?: { extractValue?: boolean },
		) => {
			const value = options.parameters?.[name];
			if (value === undefined) {
				if (fallback !== undefined) return fallback;
				throw new Error(`Test harness has no parameter "${name}"`);
			}
			// resourceLocator values collapse to their id when extractValue is set.
			if (extra?.extractValue === true && typeof value === 'object' && value !== null) {
				return (value as { value: unknown }).value;
			}
			return value;
		},
		logger: {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {},
		},
		helpers: {
			httpRequest,
			httpRequestWithAuthentication,
			assertBinaryData: (_itemIndex: number, propertyName: string) => {
				const entry = options.binary?.[propertyName];
				if (entry === undefined) {
					throw new Error(`No binary data named "${propertyName}"`);
				}
				return entry;
			},
			getBinaryDataBuffer: async (_itemIndex: number, propertyName: string) => {
				const entry = options.binary?.[propertyName];
				if (entry === undefined) throw new Error(`No binary data named "${propertyName}"`);
				return entry.data;
			},
			prepareBinaryData: async (buffer: Buffer, fileName?: string, mimeType?: string) => ({
				data: buffer.toString('base64'),
				fileName,
				mimeType,
				fileSize: buffer.length,
			}),
		},
	} as unknown as IExecuteFunctions & ILoadOptionsFunctions;

	return { ctx, requests, sleeps };
}
