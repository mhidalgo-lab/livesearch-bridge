// SPDX-License-Identifier: Apache-2.0
// `LB_OTLP_ENDPOINT` and `LB_OTLP_HEADERS` (ADR-0023). Read once, when configuration loads. The standard `OTEL_*`
// variables are not read at all: a variable set for something else must not start sending data.
import { Secret } from '../secret.ts';

export const OTLP_SETTING_NAMES: readonly string[] = ['LB_OTLP_ENDPOINT', 'LB_OTLP_HEADERS'];

export interface OtlpSettings {
  /** The base URL, without a trailing slash; `/v1/traces`, `/v1/metrics` and `/v1/logs` are appended. */
  readonly endpoint: string;
  /** The raw `name=value,name=value` text. Parsed only where it goes on the wire. */
  readonly headers?: Secret | undefined;
}

/** The message names the setting and never repeats its value. */
export class OtlpSettingError extends Error {
  override readonly name = 'OtlpSettingError';
}

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const HEADER_VALUE_RE = /^[\x21-\x7e]([\x20-\x7e]{0,4094}[\x21-\x7e])?$/;
const RESERVED_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'host',
  'transfer-encoding',
  'upgrade',
];
const MAX_HEADERS = 10;

/** The headers of `LB_OTLP_HEADERS`, or undefined when the text is not valid. */
export function parseOtlpHeaders(text: string): Array<[string, string]> | undefined {
  const out: Array<[string, string]> = [];
  for (const part of text.split(',')) {
    if (part.trim() === '') continue;
    const at = part.indexOf('=');
    if (at < 0) return undefined;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!HEADER_NAME_RE.test(name) || RESERVED_HEADERS.includes(name.toLowerCase())) return undefined;
    if (!HEADER_VALUE_RE.test(value)) return undefined;
    out.push([name, value]);
  }
  return out.length > 0 && out.length <= MAX_HEADERS ? out : undefined;
}

function endpointFrom(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OtlpSettingError('LB_OTLP_ENDPOINT must be a URL such as https://collector.example:4318.');
  }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname)))) {
    throw new OtlpSettingError(
      'LB_OTLP_ENDPOINT must use https (http is accepted only for 127.0.0.1, localhost and [::1]).',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new OtlpSettingError(
      'LB_OTLP_ENDPOINT must not hold credentials; put an authorization header in LB_OTLP_HEADERS.',
    );
  }
  if (url.search !== '' || url.hash !== '') {
    throw new OtlpSettingError('LB_OTLP_ENDPOINT must not have a query or a fragment.');
  }
  const base = url.href.replace(/\/+$/, '');
  if (/\/v1\/(traces|metrics|logs)$/.test(base)) {
    throw new OtlpSettingError(
      'LB_OTLP_ENDPOINT is the base URL of the collector: leave out /v1/traces, /v1/metrics and /v1/logs.',
    );
  }
  return base;
}

/** Undefined when telemetry is off (no `LB_OTLP_ENDPOINT`). */
export function otlpSettingsFrom(
  env: Readonly<Record<string, string | undefined>>,
): OtlpSettings | undefined {
  const endpoint = env['LB_OTLP_ENDPOINT']?.trim() ?? '';
  const headers = env['LB_OTLP_HEADERS']?.trim() ?? '';
  if (endpoint === '') {
    if (headers !== '') throw new OtlpSettingError('LB_OTLP_HEADERS is set but LB_OTLP_ENDPOINT is not.');
    return undefined;
  }
  if (headers !== '' && parseOtlpHeaders(headers) === undefined) {
    throw new OtlpSettingError(
      `LB_OTLP_HEADERS must be name=value pairs separated by commas (at most ${MAX_HEADERS}, visible ASCII, no commas inside a value, and not Content-Type, Content-Length or Host).`,
    );
  }
  return {
    endpoint: endpointFrom(endpoint),
    ...(headers === '' ? {} : { headers: new Secret(headers) }),
  };
}
