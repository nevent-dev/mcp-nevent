/**
 * Sender addresses of `nevent_sending_setup` are masked (`a***@domain`) for restricted sessions
 * (bearer-passthrough, read-only OAuth clients) and whenever the session cannot be determined; Admin / Owner
 * sessions keep the full values.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, DATA, routedFetch, setupChannels, parse, TEST_SESSION_JWT } from './helpers/coverage-harness.js';
import { DataClient } from '../clients/data-client.js';
import { createNeventServer } from '../server.js';
import { shouldMaskPersonalData, runWithToolCallContext } from '../call-context.js';
import { maskEmailsDeep } from '../tools/channel-projections.js';
import { createBearerToolFilter } from '../config/bearer-passthrough.js';
import { isToolAllowedForReadOnlyClient } from '../config/client-restrictions.js';

const identity = {
  id: 'si1',
  sendingDomainId: 'sd1',
  state: 'ACTIVE',
  defaultSender: true,
  active: { revision: 2, displayName: 'Big Night', fromEmail: 'hola@bignight.es', replyTo: 'Ana Perez <ana.perez@bignight.es>' },
  draft: { revision: 3, displayName: 'Big Night', fromEmail: 'hola@bignight.es', warnings: ['reply-to ana.perez@bignight.es bounces'] },
};
const options = {
  enabled: true,
  defaultIdentityId: 'si1',
  senders: [{ identityId: 'si1', state: 'ACTIVE', default: true, selectable: true, displayName: 'Big Night', fromEmail: 'hola@bignight.es', replyTo: 'info@bignight.es', domain: 'bignight.es' }],
};
const routes = {
  [`GET ${API}/sender-identities`]: [identity],
  [`GET ${API}/sender-identities/campaign-options`]: options,
  [`GET ${API}/sending-domains`]: [{ id: 'sd1', domain: 'bignight.es', state: 'ACTIVE' }],
};

afterEach(() => vi.unstubAllGlobals());

describe('sender addresses in nevent_sending_setup', () => {
  it('restricted session: from and reply-to are masked, the domain stays whole', async () => {
    const { server } = setupChannels(routedFetch(routes).impl, TEST_SESSION_JWT, true);
    const out = parse(await server.invoke('nevent_sending_setup', {})) as any;
    expect(out.senders[0].active.fromEmail).toBe('h***@bignight.es');
    expect(out.senders[0].active.replyTo).toBe('Ana Perez <a***@bignight.es>');
    expect(out.senders[0].draft.warnings[0]).toBe('reply-to a***@bignight.es bounces');
    expect(JSON.stringify(out)).not.toMatch(/hola@|ana\.perez@/);
    expect(out.senders[0].sendingDomainId).toBe('sd1');
  });

  it('restricted session: campaign_options is masked too and the domain view is untouched', async () => {
    const { server } = setupChannels(routedFetch(routes).impl, TEST_SESSION_JWT, true);
    const opts = parse(await server.invoke('nevent_sending_setup', { view: 'campaign_options' })) as any;
    expect(opts.senders[0]).toMatchObject({ fromEmail: 'h***@bignight.es', replyTo: 'i***@bignight.es', domain: 'bignight.es' });
    const domains = parse(await server.invoke('nevent_sending_setup', { view: 'domains' })) as any;
    expect(domains.domains[0].domain).toBe('bignight.es');
  });

  it('normal (Admin / Owner) session: full values', async () => {
    const { server } = setupChannels(routedFetch(routes).impl, TEST_SESSION_JWT, false);
    const out = parse(await server.invoke('nevent_sending_setup', {})) as any;
    expect(out.senders[0].active.fromEmail).toBe('hola@bignight.es');
    expect(out.senders[0].active.replyTo).toBe('Ana Perez <ana.perez@bignight.es>');
  });

  it('fail-closed: with no call context at all the answer is "mask"', () => {
    expect(shouldMaskPersonalData()).toBe(true);
    expect(runWithToolCallContext({ toolName: 't', userId: null, getTenantId: () => null, getHomeTenantId: () => null, maskPersonalData: false }, shouldMaskPersonalData)).toBe(false);
  });

  it('maskEmailsDeep is idempotent and leaves non-addresses alone', () => {
    const once = maskEmailsDeep({ a: ['x@y.com', 'no address', 3, null] });
    expect(once).toEqual({ a: ['x***@y.com'.replace('x***', 'x***'), 'no address', 3, null] });
    expect(maskEmailsDeep(once)).toEqual(once);
  });
});

describe('the session flag is derived from the session policy (createNeventServer)', () => {
  type Registered = { handler: (p: Record<string, unknown>, extra: unknown) => Promise<unknown> };

  async function sendersAs(opts: { toolFilter?: (t: string) => boolean; principalLog?: { principalType: 'HUMAN'; effectiveTenantId: string } }) {
    vi.stubGlobal('fetch', routedFetch(routes).impl);
    const server = createNeventServer({
      dataClient: new DataClient({ baseUrl: DATA, jwtToken: TEST_SESSION_JWT }, 'tenant-xyz'),
      neventApiUrl: API,
      userId: 'user-test',
      enableToolCallLogging: false,
      ...opts,
    } as never);
    const tools = (server as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;
    return parse(await tools['nevent_sending_setup']!.handler({}, {})) as any;
  }

  it('bearer-passthrough session (nev-helpbot): masked', async () => {
    const out = await sendersAs({
      toolFilter: createBearerToolFilter('HUMAN', 'off' as never),
      principalLog: { principalType: 'HUMAN', effectiveTenantId: 'tenant-xyz' },
    });
    expect(out.senders[0].active.fromEmail).toBe('h***@bignight.es');
  });

  it('read-only OAuth client: masked', async () => {
    const out = await sendersAs({ toolFilter: isToolAllowedForReadOnlyClient });
    expect(out.senders[0].active.fromEmail).toBe('h***@bignight.es');
  });

  it('unrestricted OAuth session: full', async () => {
    const out = await sendersAs({});
    expect(out.senders[0].active.fromEmail).toBe('hola@bignight.es');
  });
});
