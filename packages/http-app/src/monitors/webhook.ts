// SPDX-License-Identifier: Apache-2.0
// Webhook delivery (ADR-0022, THREAT_MODEL T78-T81). The URL must name a host of `LB_WEBHOOK_HOSTS`, checked when it is
// saved and again before every send. HTTPS on the default port, no credentials in the URL, no redirect followed, a
// timeout, the response body discarded unread, few retries. On Node the host's addresses must all be public and the
// socket connects only to a vetted one (the host passes `resolveHost` and a pinned fetch); a Worker's requests leave
// from the provider's network and cannot reach the operator's.

import { isPublicIpAddress, type ResolveHost } from '@livesearch-bridge/auth';
import { type Clock, type FetchLike, noRedirects } from '@livesearch-bridge/core';

export const WEBHOOK_TIMEOUT_MS = 10_000;
/** Waits before the second and third attempt. */
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = Object.freeze([500, 2_000]);
export const MAX_URL_CHARS = 1024;
export const SIGNATURE_HEADER = 'LB-Webhook-Signature';
export const TIMESTAMP_HEADER = 'LB-Webhook-Timestamp';
export const DELIVERY_HEADER = 'LB-Webhook-Id';

export type UrlProblem = 'webhooks-off' | 'not-a-url' | 'not-https' | 'port' | 'credentials' | 'host';

export const URL_PROBLEM_TEXT: Readonly<Record<UrlProblem, string>> = Object.freeze({
  'webhooks-off': 'Webhooks are off on this server: the operator sets LB_WEBHOOK_HOSTS.',
  'not-a-url': 'The webhook must be a URL of at most 1024 characters.',
  'not-https': 'The webhook URL must use https.',
  port: 'The webhook URL must use the default https port.',
  credentials: 'The webhook URL must not contain a user name or a password.',
  host: 'The host of the webhook URL is not one of LB_WEBHOOK_HOSTS.',
});

export function checkWebhookUrl(
  url: string,
  hosts: readonly string[],
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly problem: UrlProblem } {
  const no = (problem: UrlProblem) => ({ ok: false as const, problem });
  if (hosts.length === 0) return no('webhooks-off');
  if (url.length > MAX_URL_CHARS) return no('not-a-url');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return no('not-a-url');
  }
  if (parsed.protocol !== 'https:') return no('not-https');
  if (parsed.port !== '') return no('port');
  if (parsed.username !== '' || parsed.password !== '') return no('credentials');
  if (!hosts.includes(parsed.hostname)) return no('host');
  return { ok: true, url: parsed };
}

/** `v1=` and the hex HMAC-SHA-256, keyed by the secret's text, of `{timestamp}.{body}`. */
export async function signWebhook(secret: string, timestamp: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
  return `v1=${Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export interface WebhookSender {
  readonly hosts: readonly string[];
  /** Node: a fetch that connects only to vetted public addresses. Worker: the outbound fetch. */
  readonly fetch: FetchLike;
  /** Node only: every address of the host must be public. */
  readonly resolveHost?: ResolveHost | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

export interface Delivery {
  /** `pending`: tried without success, and tried again later. `dropped`: no longer wanted when its turn came. */
  readonly status: 'delivered' | 'failed' | 'refused' | 'pending' | 'dropped';
  /** Our own code: never a text from the receiver. */
  readonly code: string;
  readonly attempts: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Ends with `wait`, or as soon as `stop` is aborted. */
async function untilStopped(wait: Promise<void>, stop: AbortSignal | undefined): Promise<void> {
  if (stop === undefined) return wait;
  if (stop.aborted) return;
  let end: () => void = () => undefined;
  const ended = new Promise<void>((done) => {
    end = done;
    stop.addEventListener('abort', end, { once: true });
  });
  await Promise.race([wait, ended]);
  stop.removeEventListener('abort', end);
}

export async function deliverWebhook(
  sender: WebhookSender,
  clock: Clock,
  message: {
    readonly url: string;
    readonly secret: string;
    readonly body: string;
    readonly deliveryId: string;
    /** Ends the attempts and the waits between them. */
    readonly stop?: AbortSignal | undefined;
  },
): Promise<Delivery> {
  const checked = checkWebhookUrl(message.url, sender.hosts);
  if (!checked.ok) return { status: 'refused', code: `url-${checked.problem}`, attempts: 0 };
  if (sender.resolveHost !== undefined) {
    let addresses: readonly string[];
    try {
      addresses = await sender.resolveHost(checked.url.hostname);
    } catch {
      return { status: 'failed', code: 'resolve', attempts: 0 };
    }
    if (addresses.length === 0 || !addresses.every(isPublicIpAddress))
      return { status: 'refused', code: 'address', attempts: 0 };
  }
  const send = noRedirects(sender.fetch);
  const sleep = sender.sleep ?? defaultSleep;
  let attempts = 0;
  for (;;) {
    attempts++;
    const timestamp = String(Math.floor(clock.now() / 1000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), sender.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
    let code: string;
    let again: boolean;
    try {
      const response = await send(checked.url.href, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'livesearch-bridge-webhook',
          [DELIVERY_HEADER]: message.deliveryId,
          [TIMESTAMP_HEADER]: timestamp,
          [SIGNATURE_HEADER]: await signWebhook(message.secret, timestamp, message.body),
        },
        body: message.body,
        signal: message.stop ? AbortSignal.any([controller.signal, message.stop]) : controller.signal,
      });
      // Nothing in the answer is used: drop it unread, whatever its size.
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 200 && response.status < 300)
        return { status: 'delivered', code: 'ok', attempts };
      code = `http-${response.status}`;
      again = response.status >= 500 || response.status === 408 || response.status === 429;
    } catch {
      code = controller.signal.aborted ? 'timeout' : 'network';
      again = true;
    } finally {
      clearTimeout(timer);
    }
    if (message.stop?.aborted) return { status: 'failed', code: 'stopped', attempts };
    const wait = WEBHOOK_RETRY_DELAYS_MS[attempts - 1];
    if (!again || wait === undefined) return { status: 'failed', code, attempts };
    await untilStopped(sleep(wait), message.stop);
    if (message.stop?.aborted) return { status: 'failed', code: 'stopped', attempts };
  }
}
