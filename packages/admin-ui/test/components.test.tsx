// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
import { describe, expect, it } from 'vitest';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmAction,
  DataTable,
  EmptyState,
  Facts,
  Flash,
  Form,
  FormErrors,
  Layout,
  LinkButton,
  localHref,
  NAV_ITEMS,
  Pager,
  RadioGroup,
  SecretOnce,
  SelectField,
  TextAreaField,
  TextField,
  Time,
} from '../src/components.tsx';
import { renderDocument } from '../src/pages.tsx';
import { HOSTILE, panelFor } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

const render = (node: Parameters<typeof renderDocument>[0]): string => renderDocument(node);

describe('escaping', () => {
  it('escapes hostile text everywhere a screen puts data', () => {
    const html = render(
      <Layout title={HOSTILE} panel={panelFor('owner')} flash={{ kind: 'error', text: HOSTILE }}>
        <Form action="/admin/x" csrf="t">
          <TextField name="a" label={HOSTILE} hint={HOSTILE} error={HOSTILE} value={HOSTILE} />
          <TextAreaField name="b" label={HOSTILE} value={HOSTILE} />
          <SelectField
            name="c"
            label={HOSTILE}
            value={HOSTILE}
            options={[{ value: HOSTILE, label: HOSTILE }]}
          />
          <Checkbox name="d" label={HOSTILE} value={HOSTILE} hint={HOSTILE} />
          <RadioGroup name="e" legend={HOSTILE} options={[{ value: HOSTILE, label: HOSTILE }]} />
          <Button name={HOSTILE} value={HOSTILE}>
            {HOSTILE}
          </Button>
        </Form>
        <DataTable
          caption={HOSTILE}
          empty={HOSTILE}
          columns={[{ header: HOSTILE, cell: (r: string) => r }]}
          rows={[HOSTILE]}
        />
        <Facts items={[[HOSTILE, HOSTILE]]} />
        <Badge tone="ok">{HOSTILE}</Badge>
        <Card id="k" title={HOSTILE}>
          {HOSTILE}
        </Card>
        <EmptyState message={HOSTILE} action={{ href: '/admin/x', label: HOSTILE }} />
        <FormErrors message={HOSTILE} />
        <SecretOnce id="s" label={HOSTILE} value={HOSTILE} />
        <ConfirmAction action="/admin/x" csrf="t" summary={HOSTILE} confirm={HOSTILE} />
      </Layout>,
    );
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toMatch(/"[^"]*"'>/); // no attribute broken out of its quotes
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(pageProblems(html)).toEqual([]);
  });

  it('refuses javascript:, protocol-relative and absolute URLs in every href-like value', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      '//evil.test/',
      'https://evil.test/',
      '\\\\evil',
      '/\\evil',
      'x',
      '',
      '/a b',
      '/é',
    ]) {
      expect(() => localHref(bad), bad).toThrow(TypeError);
      expect(() => render(<LinkButton href={bad}>x</LinkButton>), bad).toThrow(TypeError);
      expect(() => render(<Form action={bad} csrf="t" />), bad).toThrow(TypeError);
      expect(() => render(<Pager label="p" prev={bad} next={null} />), bad).toThrow(TypeError);
      expect(() => render(<EmptyState message="m" action={{ href: bad, label: 'l' }} />), bad).toThrow(
        TypeError,
      );
    }
    expect(localHref('/admin/users?cursor=a%2Fb')).toBe('/admin/users?cursor=a%2Fb');
  });

  it('never puts a value into a password field', () => {
    const html = render(<TextField name="token" label="t" type="password" value="hunter2" />);
    expect(html).not.toContain('hunter2');
    expect(html).toContain('autocomplete="off"');
  });
});

describe('forms', () => {
  it('every form carries the hidden CSRF field with the session token', () => {
    const html = render(
      <Form action="/admin/x" csrf={`tok"><b>`}>
        <Button>go</Button>
      </Form>,
    );
    expect(html).toContain('<input type="hidden" name="_csrf" value="tok&quot;&gt;&lt;b&gt;"/>');
    expect(html).toContain('method="post"');
  });

  it('the sign-out in the footer and the destructive confirm are forms with CSRF too', () => {
    const html = render(
      <Layout title="t" panel={panelFor('member')}>
        <ConfirmAction action="/admin/x/delete" csrf="t" summary="Delete" confirm="Delete it" />
      </Layout>,
    );
    const forms = html.match(/<form\b[^>]*>/g) ?? [];
    expect(forms.length).toBe(2);
    expect((html.match(/name="_csrf"/g) ?? []).length).toBe(2);
    expect(html).toContain('action="/auth/logout"');
    expect(html).toContain('data-confirm="Delete it?"');
    expect(html).toContain('name="confirm" value="yes"');
    expect(html).toContain('<details class="confirm">');
  });

  it('ties errors and hints to the field', () => {
    const html = render(<TextField name="n" label="Name" hint="h" error="bad" />);
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="n-hint n-error"');
    expect(html).toContain('id="n-error"');
  });

  it('FormErrors renders nothing without a message', () => {
    expect(FormErrors({ message: null })).toBeNull();
    expect(render(<FormErrors message="Nope." />)).toContain('role="alert"');
  });
});

describe('tables, empty states and times', () => {
  it('a table with rows, and its empty state', () => {
    const cols = [{ header: 'Name', cell: (r: { n: string }) => r.n }];
    expect(
      render(<DataTable caption="c" empty="Nothing here." columns={cols} rows={[{ n: 'a' }]} />),
    ).toContain('<td>a</td>');
    const empty = render(<DataTable caption="c" empty="Nothing here." columns={cols} rows={[]} />);
    expect(empty).toContain('Nothing here.');
    expect(empty).toContain('colspan="1"');
    expect(
      render(
        <EmptyState message="No tokens yet." action={{ href: '/admin/tokens/new', label: 'New token' }} />,
      ),
    ).toContain('href="/admin/tokens/new"');
  });

  it('shows times in UTC', () => {
    expect(render(<Time at={Date.UTC(2026, 11, 16, 8, 5)} />)).toContain('2026-12-16 08:05 UTC');
  });

  it('flash messages are alerts only when they are errors', () => {
    expect(render(<Flash message={{ kind: 'error', text: 'e' }} />)).toContain('role="alert"');
    expect(render(<Flash message={{ kind: 'success', text: 's' }} />)).toContain('role="status"');
  });

  it('a copy button starts hidden and names its target', () => {
    const html = render(<SecretOnce id="tok" label="Token" value="lb_x" />);
    expect(html).toContain('data-copy="tok"');
    expect(html).toMatch(/<button[^>]*\shidden/);
  });
});

describe('paging', () => {
  it('renders previous and next, or nothing', () => {
    expect(Pager({ label: 'p', prev: null, next: null })).toBeNull();
    const html = render(
      <Pager label="Users pages" prev="/admin/users?cursor=a" next="/admin/users?cursor=b" />,
    );
    expect(html).toContain('href="/admin/users?cursor=a"');
    expect(html).toContain('href="/admin/users?cursor=b"');
    expect(html).toContain('aria-label="Users pages"');
    expect(render(<Pager label="p" prev={null} next="/admin/x?cursor=1" />)).not.toContain('Previous');
  });
});

describe('navigation', () => {
  const nav = (role: 'owner' | 'admin' | 'member') =>
    [
      ...render(<Layout title="t" panel={panelFor(role)} />).matchAll(
        /<a href="(\/admin[^"]*)"[^>]*>([^<]+)<\/a>/g,
      ),
    ]
      .map((m) => m[2])
      .filter((label) => NAV_ITEMS.some((i) => i.label === label));

  it('owners and admins see every entry', () => {
    const all = [
      'Overview',
      'Credentials',
      'Scopes',
      'Workspaces',
      'Monitors',
      'Users',
      'Tokens',
      'Audit',
      'Usage',
      'Changes',
      'My access',
      'Connect',
      'Account',
    ];
    expect(nav('owner')).toEqual(all);
    expect(nav('admin')).toEqual(all);
  });

  it('members see only their own', () => {
    expect(nav('member')).toEqual(['Changes', 'My access', 'Connect', 'Account']);
  });

  it('shows the OAuth entries only while OAuth is on (ADR-0019)', () => {
    const withOAuth = (role: 'owner' | 'admin' | 'member') =>
      [
        ...render(<Layout title="t" panel={{ ...panelFor(role), oauth: true }} />).matchAll(
          /<a href="(\/admin[^"]*)"[^>]*>([^<]+)<\/a>/g,
        ),
      ].map((m) => m[2]);
    expect(withOAuth('owner')).toEqual(expect.arrayContaining(['OAuth', 'Connected apps']));
    expect(withOAuth('admin')).toEqual(expect.arrayContaining(['OAuth', 'Connected apps']));
    expect(withOAuth('member')).toContain('Connected apps');
    expect(withOAuth('member')).not.toContain('OAuth');
    for (const role of ['owner', 'member'] as const) {
      expect(nav(role)).not.toContain('Connected apps');
      expect(nav(role)).not.toContain('OAuth');
    }
  });

  it('marks the current page', () => {
    const html = render(<Layout title="t" panel={panelFor('owner')} current="/admin/users" />);
    expect(html).toContain('<a href="/admin/users" aria-current="page">');
  });

  it('a signed-out layout has no navigation and no sign-out form', () => {
    const html = render(<Layout title="t" />);
    expect(html).not.toContain('<nav');
    expect(html).not.toContain('/auth/logout');
  });
});

describe('document', () => {
  it('loads one hashed stylesheet and one deferred script, same-origin with integrity', () => {
    const html = render(<Layout title="t" />);
    expect(html).toMatch(
      /<link rel="stylesheet" href="\/admin\/assets\/admin\.[0-9a-f]{16}\.css" integrity="sha384-/,
    );
    expect(html).toMatch(
      /<script src="\/admin\/assets\/admin\.[0-9a-f]{16}\.js" integrity="sha384-[^"]+" defer="">/,
    );
    expect(html).toContain('name="viewport"');
    expect(html.startsWith('<!doctype html>')).toBe(true);
  });
});
