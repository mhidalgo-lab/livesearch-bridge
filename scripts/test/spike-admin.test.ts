// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adminReadonlyFetch,
  checkEndpoint,
  isReadOnlyDocument,
  scrub,
  shapeOf,
  signGatewayJwt,
  summarizeSchema,
} from '../../spikes/livesearch-admin/guard.ts';

describe('admin spike guard (P0-04)', () => {
  it('accepts only https Adobe API endpoints without credentials, query or fragment', () => {
    expect(checkEndpoint('https://commerce.adobe.io/search/admin/graphql').hostname).toBe(
      'commerce.adobe.io',
    );
    for (const bad of [
      'http://commerce.adobe.io/graphql',
      'https://commerce.adobe.io.evil.example/graphql',
      'https://evil.example/graphql',
      'https://user:pw@commerce.adobe.io/graphql',
      'https://commerce.adobe.io/graphql?x=1',
      'https://commerce.adobe.io/graphql#f',
      'not a url',
    ])
      expect(() => checkEndpoint(bad), bad).toThrow();
  });

  it('treats only queries as read-only, ignoring keywords inside strings and comments', () => {
    expect(isReadOnlyDocument('query A { synonyms { id } }')).toBe(true);
    expect(isReadOnlyDocument('{ __typename }')).toBe(true);
    expect(isReadOnlyDocument('query A { x(note: "mutation here") }  # mutation in a comment')).toBe(true);
    expect(isReadOnlyDocument('mutation A { deleteRule(id: 1) }')).toBe(false);
    expect(isReadOnlyDocument('query A { a } mutation B { b }')).toBe(false);
    expect(isReadOnlyDocument('subscription S { s }')).toBe(false);
    expect(isReadOnlyDocument('')).toBe(false);
  });

  it('lets through only POSTed read-only queries to the one endpoint, never following redirects', async () => {
    const endpoint = checkEndpoint('https://commerce.adobe.io/admin/graphql');
    const seen: Array<{ url: string; redirect?: string | undefined }> = [];
    const guarded = adminReadonlyFetch(endpoint, async (url, init) => {
      seen.push({ url, redirect: init?.redirect });
      return new Response('{}');
    });
    const body = (query: string) => JSON.stringify({ query });
    await guarded(endpoint.href, { method: 'POST', body: body('query Q { a }') });
    expect(seen).toEqual([{ url: endpoint.href, redirect: 'manual' }]);
    await expect(
      guarded('https://commerce.adobe.io/other', { method: 'POST', body: body('query Q { a }') }),
    ).rejects.toThrow(/outside/);
    await expect(guarded(endpoint.href, { method: 'GET' })).rejects.toThrow(/POST/);
    await expect(guarded(endpoint.href, { method: 'POST', body: body('mutation M { a }') })).rejects.toThrow(
      /read-only/,
    );
    await expect(guarded(endpoint.href, { method: 'POST', body: 'not json' })).rejects.toThrow(/JSON/);
    expect(seen).toHaveLength(1);
  });

  it('signs an RS256 JWT that verifies with the public key, with {{now}} claims resolved', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwt = await signGatewayJwt(pem, { sub: 'x', iat: '{{now}}', exp: '{{now+300}}' }, 1000, {
      kid: 'k',
    });
    const [h, p, s] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k',
    });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ sub: 'x', iat: 1000, exp: 1300 });
    expect(verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('scrubs secrets, ids, tokens and e-mail addresses from upstream text', () => {
    const text =
      'env 3f2b8c1e-1111-2222-3333-444455556666 key SECRETKEY jwt eyJa.eyJb.sig mail a.b@shop.example hash ' +
      'a'.repeat(32);
    expect(scrub(text, ['SECRETKEY'])).toBe('env <uuid> key <redacted> jwt <jwt> mail <email> hash <hex>');
  });

  it('summarises introspection to names, and answers to shapes', () => {
    const summary = summarizeSchema({
      queryType: { name: 'Query' },
      mutationType: { name: 'Mutation' },
      types: [
        { name: 'Query', fields: [{ name: 'synonyms' }, { name: 'rules' }] },
        { name: 'Mutation', fields: [{ name: 'deleteRule' }] },
        { name: 'SynonymPage' },
        { name: 'MerchandisingRule' },
        { name: 'String' },
        { name: '__Type' },
      ],
    });
    expect(summary).toEqual({
      queryFields: ['rules', 'synonyms'],
      mutationFields: ['deleteRule'],
      interestingTypes: ['MerchandisingRule', 'SynonymPage'],
      typeCount: 6,
    });
    expect(summarizeSchema(undefined)).toBeUndefined();
    expect(shapeOf({ synonyms: [1, 2], page: { items: [1], total: 3, next: null }, ok: true })).toEqual({
      synonyms: 'array(2)',
      page: 'object{items:array(1), total:number, next:null}',
      ok: 'boolean',
    });
  });
});
