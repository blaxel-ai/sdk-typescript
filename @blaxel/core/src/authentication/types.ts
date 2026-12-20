
export type CredentialsType = {
  apiKey?: string;
  clientCredentials?: string;
  refresh_token?: string;
  access_token?: string;
  device_code?: string;
  expires_in?: number;
  workspace?: string;
  // Short-lived Baseten access token issued with the latest `bl login`.
  baseten_access_token?: string;
}