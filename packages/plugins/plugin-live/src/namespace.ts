export const PLUGIN_ID = "partnersinbiz.live";
export const PLUGIN_VERSION = "0.2.4";

/**
 * The gateway's admin API (plan PAR-21208 rev 5, Approach 1; T0 answer 2, PAR-21268). Loopback only.
 * The worker reaches it with plain Node `fetch`, never `ctx.http`, which blocks private IPs. See README.
 */
export const GATEWAY_ADMIN_ORIGIN = "http://127.0.0.1:41901";
