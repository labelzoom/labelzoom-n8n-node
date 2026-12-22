import type { Icon, ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * Sign in to LabelZoom instead of pasting an API key.
 *
 * `dynamicClientRegistration` makes n8n register itself with LabelZoom, so nobody has to create
 * a client ID or secret. n8n reads everything else from the metadata published at `serverUrl`.
 * It needs n8n 2.49 or later; earlier versions use the API key credential.
 */
export class LabelZoomOAuth2Api implements ICredentialType {
	name = 'labelZoomOAuth2Api';

	extends = ['oAuth2Api'];

	displayName = 'LabelZoom OAuth2 API';

	icon: Icon = { light: 'file:../icons/labelzoom.svg', dark: 'file:../icons/labelzoom.dark.svg' };

	documentationUrl = 'https://docs.labelzoom.com/integrations/n8n/';

	dynamicClientRegistration = true;

	properties: INodeProperties[] = [
		{
			displayName: 'Server URL',
			name: 'serverUrl',
			type: 'hidden',
			default: 'https://api.labelzoom.com/api',
		},
		{
			displayName: 'Grant Type',
			name: 'grantType',
			type: 'hidden',
			default: 'authorizationCode',
		},
		{
			displayName: 'Authorization URL',
			name: 'authUrl',
			type: 'hidden',
			default: 'https://api.labelzoom.com/oauth/authorize',
			required: true,
		},
		{
			displayName: 'Access Token URL',
			name: 'accessTokenUrl',
			type: 'hidden',
			default: 'https://api.labelzoom.com/oauth/token',
			required: true,
		},
		{
			displayName: 'Scope',
			name: 'scope',
			type: 'hidden',
			default: 'convert print',
		},
		{
			displayName: 'Auth URI Query Parameters',
			name: 'authQueryParameters',
			type: 'hidden',
			default: '',
		},
		{
			displayName: 'Authentication',
			name: 'authentication',
			type: 'hidden',
			default: 'body',
		},
		{
			displayName: 'Max Retries',
			name: 'maxRetries',
			type: 'number',
			typeOptions: { minValue: 0, maxValue: 5 },
			default: 2,
			description:
				'How many times to retry a rate limit (429) or a server error (5xx), with exponential backoff. Set to 0 to fail fast. Client errors are never retried.',
		},
	];
}
