// SPDX-License-Identifier: Apache-2.0
// Lifetimes and caps of the OAuth authorization server (ADR-0019). Owner decisions of 2026-12-17: opaque tokens,
// access 1 hour, refresh rotated with reuse detection, 30 days idle, 90 days absolute; at most 10 connections a user.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Lifetime of an access token. */
export const OAUTH_ACCESS_TTL_MS: number = HOUR_MS;
/** `expires_in` of the token response, in seconds. */
export const OAUTH_ACCESS_TTL_SECONDS: number = OAUTH_ACCESS_TTL_MS / 1000;
/** A refresh token expires this long after it was issued (the idle limit of a connection). */
export const OAUTH_REFRESH_IDLE_MS: number = 30 * DAY_MS;
/** A connection ends this long after it was created, whatever its refreshes (the absolute limit). */
export const OAUTH_CONNECTION_MAX_MS: number = 90 * DAY_MS;
/** Lifetime of an authorization code (used once). */
export const OAUTH_CODE_TTL_MS: number = 2 * MINUTE_MS;
/** A rotated refresh token presented again within this window is a client racing itself, not a theft. */
export const OAUTH_REFRESH_REUSE_GRACE_MS = 10_000;
/** Live connections a user may hold. */
export const OAUTH_MAX_CONNECTIONS_PER_USER = 10;
/** Registered (DCR) clients the server keeps at most. */
export const OAUTH_MAX_DCR_CLIENTS = 1000;
/** A DCR client never used for a connection is purged this long after its registration. */
export const OAUTH_DCR_UNUSED_TTL_MS: number = HOUR_MS;
/** At most this many registrations per window, counted in storage (global on every host). */
export const OAUTH_DCR_RECENT_MAX = 30;
export const OAUTH_DCR_RECENT_WINDOW_MS: number = HOUR_MS;
/** A DCR client with no live connection and no use for this long is purged. */
export const OAUTH_DCR_IDLE_TTL_MS: number = 30 * DAY_MS;
/** Registered clients that never led to a connection may hold at most this many of the `OAUTH_MAX_DCR_CLIENTS` slots. */
export const OAUTH_MAX_UNCONNECTED_DCR_CLIENTS = 900;
/** A rotated refresh token is kept this long for reuse detection, then purged. */
export const OAUTH_ROTATED_KEEP_MS: number = 7 * DAY_MS;
/** Largest body accepted by the anonymous OAuth endpoints. */
export const OAUTH_MAX_BODY_BYTES: number = 16 * 1024;
/** The one scope the server issues. */
export const OAUTH_SCOPE = 'mcp';
/** Most redirect URIs a client may declare. */
export const OAUTH_MAX_REDIRECT_URIS = 10;
/** Longest redirect URI, `state` and CIMD client id. */
export const OAUTH_MAX_URI_LENGTH = 512;
/** Longest client name kept and shown (longer names are cut). */
export const OAUTH_MAX_CLIENT_NAME = 60;
/** Longest raw `client_name` read at all. */
export const OAUTH_MAX_RAW_CLIENT_NAME = 1000;
