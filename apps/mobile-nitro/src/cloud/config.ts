// Personal build: no T4-hosted relay or identity is embedded. The relay origin stays a valid
// URL so request interception can parse it, but `.invalid` never resolves (RFC 6761).
export const CLOUD_ENABLED = false;
export const CLERK_PUBLISHABLE_KEY = "";
export const CLERK_RELAY_JWT_TEMPLATE = "t4-relay";
export const RELAY_URL = "https://relay.invalid";
