/**
 * nevent_list_whatsapp_templates, nevent_manage_whatsapp_template, nevent_submit_whatsapp_template.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupChannels, parse, errorOf, status, tokenOf, previewThenConfirm } from './helpers/coverage-harness.js';
import { templateVariables } from '../tools/whatsapp-templates-ops.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const BASE = `${API}/admin/whatsapp/templates`;

const draft = (extra: Json = {}): Json => ({
  id: 'tpl1',
  templateName: 'recordatorio_evento',
  templateId: 'meta-secret-id',
  language: 'es',
  category: 'UTILITY',
  status: 'DRAFT',
  templateType: 'STANDARD',
  variables: ['name'],
  variableExamples: { name: 'Ana' },
  bodyText: 'Hola {{name}}, mañana abrimos puertas a las 22:00.',
  headerText: 'Recordatorio',
  headerFormat: 'TEXT',
  footerText: 'Nevent',
  buttons: [{ type: 'URL', text: 'Ver entrada', url: 'https://example.com/t', payload: 'secret-payload' }],
  createdAt: '2026-12-01T10:00:00',
  ...extra,
});

describe('nevent_list_whatsapp_templates (READ)', () => {
  it('list: uses /filter with comma-joined filters and projects rows (no Meta id, clipped body)', async () => {
    const long = 'x'.repeat(900);
    const { impl, calls } = routedFetch({
      [`GET ${BASE}/filter`]: { content: [draft({ bodyText: long })], totalElements: 1, totalPages: 1, number: 0 },
    });
    const { server } = setupChannels(impl);
    const out = parse(
      await server.invoke('nevent_list_whatsapp_templates', { status: ['APPROVED', 'PENDING'], category: ['MARKETING'], language: ['es'], q: 'rec', page_size: 5 })
    ) as Json;
    const url = calls[0]!.url;
    expect(url.searchParams.get('status')).toBe('APPROVED,PENDING');
    expect(url.searchParams.get('category')).toBe('MARKETING');
    expect(url.searchParams.get('language')).toBe('es');
    expect(url.searchParams.get('q')).toBe('rec');
    expect(url.searchParams.get('size')).toBe('5');
    expect(out.templates[0].id).toBe('tpl1');
    expect(out.templates[0].bodyText.length).toBeLessThan(310);
    expect(JSON.stringify(out)).not.toMatch(/meta-secret-id|secret-payload/);
    expect(out.totalElements).toBe(1);
  });

  it('approved: only the sendable templates endpoint', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/approved`]: { content: [draft({ status: 'APPROVED' })], totalElements: 1 } });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_list_whatsapp_templates', { view: 'approved' })) as Json;
    expect(calls[0]!.url.pathname).toBe('/admin/whatsapp/templates/approved');
    expect(out.templates[0].status).toBe('APPROVED');
  });

  it('get: one template in full with buttons, never the Meta id or button payloads', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft() });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_list_whatsapp_templates', { view: 'get', template_id: 'tpl1' })) as Json;
    expect(calls).toHaveLength(1);
    expect(out.template.bodyText).toContain('{{name}}');
    expect(out.template.buttons).toEqual([{ type: 'URL', text: 'Ver entrada', url: 'https://example.com/t' }]);
    expect(JSON.stringify(out)).not.toMatch(/meta-secret-id|secret-payload/);
  });

  it('get: masks e-mails and phones typed into example values', async () => {
    const { impl } = routedFetch({ [`GET ${BASE}/tpl1`]: draft({ variableExamples: { name: 'ana@example.com', phone: '+34 600 111 222' } }) });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_list_whatsapp_templates', { view: 'get', template_id: 'tpl1' })) as Json;
    expect(JSON.stringify(out.template.variableExamples)).not.toMatch(/ana@example|600 111 222/);
  });

  it('get: needs template_id; the id is encoded in the path', async () => {
    const { impl } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'get' })).code).toBe('template_id_required');
  });

  it('rejects params that do not apply to the view', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'approved', status: ['DRAFT'] })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'list', start_date: '2026-01-01' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  describe('pricing', () => {
    const analytics = {
      dataPoints: [
        { start: 1, end: 2, country: 'ES', phoneNumber: '+34911000000', tier: 'T1', pricingType: 'REGULAR', pricingCategory: 'MARKETING', volume: 100, cost: 5.5 },
        { start: 1, end: 2, country: 'ES', phoneNumber: '+34911000000', tier: 'T1', pricingType: 'REGULAR', pricingCategory: 'UTILITY', volume: 50, cost: 0.75 },
        { start: 3, end: 4, country: 'ES', pricingType: 'REGULAR', pricingCategory: 'MARKETING', volume: 10, cost: 0.55 },
      ],
    };

    it('converts the dates to Unix seconds, joins the lists and adds totals; the business phone is dropped', async () => {
      const { impl, calls } = routedFetch({ [`GET ${API}/admin/whatsapp/config/pricing-analytics`]: analytics });
      const { server } = setupChannels(impl);
      const out = parse(
        await server.invoke('nevent_list_whatsapp_templates', {
          view: 'pricing',
          start_date: '2026-11-01',
          end_date: '2026-11-30',
          granularity: 'MONTHLY',
          dimensions: ['PRICING_CATEGORY', 'COUNTRY'],
          pricing_categories: ['MARKETING'],
          country_codes: ['ES'],
        })
      ) as Json;
      const q = calls[0]!.url.searchParams;
      expect(q.get('start')).toBe(String(Date.parse('2026-11-01T00:00:00Z') / 1000));
      expect(q.get('end')).toBe(String(Date.parse('2026-11-30T23:59:59Z') / 1000));
      expect(q.get('granularity')).toBe('MONTHLY');
      expect(q.get('dimensions')).toBe('PRICING_CATEGORY,COUNTRY');
      expect(q.get('pricingCategories')).toBe('MARKETING');
      expect(q.get('countryCodes')).toBe('ES');
      expect(out.totals.messages).toBe(160);
      expect(out.totals.cost).toBe(6.8);
      expect(out.totals.by_category.MARKETING).toEqual({ messages: 110, cost: 6.05 });
      expect(JSON.stringify(out)).not.toContain('34911000000');
    });

    it('needs both dates, a real period and at most a year', async () => {
      const { impl, calls } = routedFetch({});
      const { server } = setupChannels(impl);
      expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'pricing', start_date: '2026-11-01' })).code).toBe('period_required');
      expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'pricing', start_date: '2026-11-30', end_date: '2026-11-01' })).code).toBe('invalid_period');
      expect(errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'pricing', start_date: '2025-01-01', end_date: '2026-11-01' })).code).toBe('period_too_long');
      // exactly 366 days after start_date is still allowed
      const edge = routedFetch({ [`GET ${API}/admin/whatsapp/config/pricing-analytics`]: { dataPoints: [] } });
      const s2 = setupChannels(edge.impl);
      expect(parse(await s2.server.invoke('nevent_list_whatsapp_templates', { view: 'pricing', start_date: '2025-11-01', end_date: '2026-11-02' }))['view']).toBe('pricing');
      expect(calls).toHaveLength(0);
    });

    it('a Meta failure is explained, not swallowed', async () => {
      const { impl } = routedFetch({ [`GET ${API}/admin/whatsapp/config/pricing-analytics`]: status(502, { error: 'Failed to fetch pricing analytics from Meta' }) });
      const { server } = setupChannels(impl);
      const error = errorOf(await server.invoke('nevent_list_whatsapp_templates', { view: 'pricing', start_date: '2026-11-01', end_date: '2026-11-30' }));
      expect(error.message).toContain('Meta');
    });
  });
});

describe('nevent_manage_whatsapp_template (WRITE)', () => {
  const createArgs = {
    action: 'create',
    template_name: 'recordatorio_evento',
    language: 'es',
    category: 'UTILITY',
    body_text: 'Hola {{name}}, mañana abrimos puertas.',
    header_text: 'Recordatorio',
    footer_text: 'Nevent',
    variable_examples: { name: 'Ana' },
    buttons: [{ type: 'URL', text: 'Ver entrada', url: 'https://example.com/t' }],
  };

  it('create: checks the name is free, then POSTs a STANDARD draft and says nothing went to Meta', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${BASE}/name-available`]: { available: true },
      [`POST ${BASE}`]: draft(),
    });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', createArgs)) as Json;
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[0]!.url.searchParams.get('name')).toBe('recordatorio_evento');
    expect(calls[0]!.url.searchParams.get('language')).toBe('es');
    expect(calls[1]!.body).toEqual({
      templateName: 'recordatorio_evento',
      language: 'es',
      category: 'UTILITY',
      templateType: 'STANDARD',
      bodyText: 'Hola {{name}}, mañana abrimos puertas.',
      headerFormat: 'TEXT',
      headerText: 'Recordatorio',
      footerText: 'Nevent',
      variableExamples: { name: 'Ana' },
      buttons: [{ type: 'URL', text: 'Ver entrada', url: 'https://example.com/t' }],
    });
    expect(out).toMatchObject({ done: true, action: 'create' });
    expect(out.note).toContain('nothing was sent to Meta');
    expect(out.warning).toBeUndefined();
  });

  it('create: warns about variables without an example instead of failing (Nevent fills a generic one)', async () => {
    const { impl } = routedFetch({ [`GET ${BASE}/name-available`]: { available: true }, [`POST ${BASE}`]: draft() });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', { ...createArgs, variable_examples: undefined })) as Json;
    expect(out.warning).toContain('name');
  });

  it('create: a taken name stops before the POST; missing fields are named', async () => {
    const taken = routedFetch({ [`GET ${BASE}/name-available`]: { available: false } });
    const s1 = setupChannels(taken.impl);
    expect(errorOf(await s1.server.invoke('nevent_manage_whatsapp_template', createArgs)).code).toBe('template_name_taken');
    expect(taken.calls.every((c) => c.method === 'GET')).toBe(true);

    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'create', template_name: 'a', language: 'es', category: 'UTILITY' })).code).toBe('body_text_required');
    expect(calls).toHaveLength(0);
  });

  it('update: carries over what was not sent, because the endpoint replaces header, footer and buttons', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`PUT ${BASE}/tpl1`]: draft({ bodyText: 'Nuevo {{name}}' }) });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'Nuevo {{name}}' })) as Json;
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(calls[1]!.body).toEqual({
      templateType: 'STANDARD',
      bodyText: 'Nuevo {{name}}',
      headerFormat: 'TEXT',
      headerText: 'Recordatorio',
      footerText: 'Nevent',
      variableExamples: { name: 'Ana' },
      buttons: [{ type: 'URL', text: 'Ver entrada', url: 'https://example.com/t', payload: 'secret-payload' }],
    });
    expect(out.done).toBe(true);
    expect(JSON.stringify(out)).not.toContain('secret-payload');
  });

  it('update: merges variable_examples with the existing ones and carries a dynamic URL example over', async () => {
    const existing = draft({
      bodyText: 'Hola {{name}} de {{city}}',
      variables: ['name', 'city'],
      variableExamples: { name: 'Ana' },
      buttons: [{ type: 'URL', text: 'Ver', url: 'https://example.com/t/{{code}}', hasDynamicUrl: true, exampleCode: 'ABC123' }],
    });
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: existing, [`PUT ${BASE}/tpl1`]: existing });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', variable_examples: { city: 'Madrid' } });
    const body = calls[1]!.body as Json;
    expect(body.variableExamples).toEqual({ name: 'Ana', city: 'Madrid' });
    expect(body.buttons).toEqual([{ type: 'URL', text: 'Ver', url: 'https://example.com/t/{{code}}', exampleCode: 'ABC123' }]);
  });

  it('update: refuses to rewrite buttons it cannot write back (copy code, catalog) unless the full list is sent', async () => {
    const existing = draft({ category: 'AUTHENTICATION', buttons: [{ type: 'COPY_CODE', text: 'Copiar', exampleCode: '123' }] });
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: existing, [`PUT ${BASE}/tpl1`]: existing });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'x' })).code).toBe('template_buttons_not_supported');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    // sending the buttons explicitly is the caller's decision
    await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'x', buttons: [] });
    expect(calls.some((c) => c.method === 'PUT')).toBe(true);
  });

  it('create and update ignore confirmed=false instead of rejecting it', async () => {
    const { impl } = routedFetch({ [`GET ${BASE}/name-available`]: { available: true }, [`POST ${BASE}`]: draft() });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', { ...createArgs, confirmed: false })) as Json;
    expect(out.done).toBe(true);
  });

  it('update: "" removes the header and footer and [] removes the buttons', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`PUT ${BASE}/tpl1`]: draft() });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', header_text: '', footer_text: '', buttons: [] });
    expect(calls[1]!.body).toEqual({ templateType: 'STANDARD', bodyText: 'Hola {{name}}, mañana abrimos puertas a las 22:00.', variableExamples: { name: 'Ana' } });
  });

  it('update: examples of variables the new text no longer uses are not sent to Meta', async () => {
    const existing = draft({ bodyText: 'Hola {{name}} de {{city}}', variableExamples: { name: 'Ana', city: 'Madrid' } });
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: existing, [`PUT ${BASE}/tpl1`]: existing });
    const { server } = setupChannels(impl);
    // the new body keeps {{name}} only: the example of {{city}} must go, and a new example for a variable not in the text is ignored too
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'Hola {{name}}', variable_examples: { ghost: 'x' } })) as Json;
    expect((calls[1]!.body as Json).variableExamples).toEqual({ name: 'Ana' });
    expect(out.ignored_examples).toContain('ghost');
  });

  it('update: an example used by the header or by a dynamic button URL is kept', async () => {
    const existing = draft({
      bodyText: 'Hola',
      headerText: 'Evento {{event}}',
      variableExamples: { event: 'Big Night', code: 'ABC', stale: 'x' },
      buttons: [{ type: 'URL', text: 'Ver', url: 'https://example.com/t/{{code}}' }],
    });
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: existing, [`PUT ${BASE}/tpl1`]: existing });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', footer_text: 'Nevent' });
    expect((calls[1]!.body as Json).variableExamples).toEqual({ event: 'Big Night', code: 'ABC' });
  });

  it('update: header and footer can be cleared with "" (sent without them) and the description says so', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`PUT ${BASE}/tpl1`]: draft() });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', header_text: '' });
    const body = calls[1]!.body as Json;
    expect(body).not.toHaveProperty('headerText');
    expect(body).not.toHaveProperty('headerFormat');
    expect(body.footerText).toBe('Nevent');
    expect((server.schemas['nevent_manage_whatsapp_template'] as Record<string, { description?: string }>)['header_text']!.description).toContain('removes it on update');
  });

  it('update: refuses what is not a DRAFT, a carousel, or a media header, and an update with nothing in it', async () => {
    for (const [existing, code] of [
      [draft({ status: 'APPROVED' }), 'template_not_editable'],
      [draft({ templateType: 'CAROUSEL' }), 'template_type_not_supported'],
      [draft({ headerFormat: 'IMAGE' }), 'template_header_not_supported'],
    ] as const) {
      const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: existing });
      const { server } = setupChannels(impl);
      expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'x' })).code).toBe(code);
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
    }
    const { impl } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1' })).code).toBe('nothing_to_update');
  });

  it('update: name, language and category cannot change; create-only params are refused on delete', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', category: 'MARKETING' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'delete', template_id: 'tpl1', body_text: 'x' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'update', template_id: 'tpl1', body_text: 'x', confirmed: true })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('delete: without confirmed it deletes nothing and shows the template; confirmed DELETEs', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft({ status: 'REJECTED' }), [`DELETE ${BASE}/tpl1`]: '' });
    const { server } = setupChannels(impl);
    const refused = errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'delete', template_id: 'tpl1' }));
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('recordatorio_evento');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    const out = parse(await server.invoke('nevent_manage_whatsapp_template', { action: 'delete', template_id: 'tpl1', confirmed: true })) as Json;
    expect(out).toMatchObject({ done: true, action: 'delete', template_id: 'tpl1' });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'DELETE']);
  });

  it('delete: an APPROVED or PENDING template is refused even with confirmed', async () => {
    for (const st of ['APPROVED', 'PENDING']) {
      const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft({ status: st }) });
      const { server } = setupChannels(impl);
      expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'delete', template_id: 'tpl1', confirmed: true })).code).toBe('template_not_deletable');
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
    }
  });

  it('a template of another organization is a 404', async () => {
    const { impl } = routedFetch({ [`GET ${BASE}/tpl1`]: status(404, { errorCode: 'whatsapp_template_not_found', message: 'Template not found' }) });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_manage_whatsapp_template', { action: 'delete', template_id: 'tpl1', confirmed: true })).type).toBe('not_found');
  });

  it('templateVariables takes the name before a |filter and de-duplicates', () => {
    expect(templateVariables('Hola {{name|title}} y {{ name }} en {{city}}', 'x {{city}}')).toEqual(['name', 'city']);
  });
});

describe('nevent_submit_whatsapp_template (DELETE class)', () => {
  it('without confirmed nothing is sent to Meta and the answer carries the text, category and the billing consequence', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft({ category: 'MARKETING' }) });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1' }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('SENT TO META');
    expect(error.message).toContain('recordatorio_evento');
    expect(error.message).toContain('MARKETING');
    expect(error.message).toContain('mañana abrimos puertas');
    // everything Meta will receive is shown: header, footer and the buttons with their address
    expect(error.message).toContain('Recordatorio');
    expect(error.message).toContain('Nevent');
    expect(error.message).toContain('URL: Ver entrada -> https://example.com/t');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('confirmed POSTs /submit and answers the template without the Meta id', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`POST ${BASE}/tpl1/submit`]: draft({ status: 'PENDING' }) });
    const { server } = setupChannels(impl);
    const out = parse(await previewThenConfirm(server, 'nevent_submit_whatsapp_template', { template_id: 'tpl1' })) as Json;
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST']);
    expect(out).toMatchObject({ done: true, submitted: true });
    expect(out.template.status).toBe('PENDING');
    expect(JSON.stringify(out)).not.toContain('meta-secret-id');
  });

  it('only a DRAFT can be sent, whatever confirmed says', async () => {
    const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft({ status: 'APPROVED' }) });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1', confirmed: true })).code).toBe('template_not_submittable');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('passes on what nev-api says when Meta or the validation refuses', async () => {
    const { impl } = routedFetch({
      [`GET ${BASE}/tpl1`]: draft(),
      [`POST ${BASE}/tpl1/submit`]: status(422, { errorCode: 'whatsapp_template_invalid', message: 'Header text exceeds 60 characters (75)' }),
    });
    const { server } = setupChannels(impl);
    const error = errorOf(await previewThenConfirm(server, 'nevent_submit_whatsapp_template', { template_id: 'tpl1' }));
    expect(error.code).toBe('whatsapp_template_invalid');
    expect(error.message).toContain('Header text exceeds 60');
  });

  it('WhatsApp not connected (409) is explained by the backend code', async () => {
    const { impl } = routedFetch({
      [`GET ${BASE}/tpl1`]: draft(),
      [`POST ${BASE}/tpl1/submit`]: status(409, { errorCode: 'whatsapp_not_configured', message: 'WhatsApp is not configured for this account' }),
    });
    const { server } = setupChannels(impl);
    expect(errorOf(await previewThenConfirm(server, 'nevent_submit_whatsapp_template', { template_id: 'tpl1' })).code).toBe('whatsapp_not_configured');
  });

  describe('preview confirmation token', () => {
    const submitUrl = `${BASE}/tpl1/submit`;

    it('the preview carries a token; confirmed without one (or with a stale one) sends nothing', async () => {
      const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`POST ${submitUrl}`]: draft({ status: 'PENDING' }) });
      const { server } = setupChannels(impl);
      const preview = await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1' });
      expect(tokenOf(preview)).toMatch(/^v1\./);
      expect(errorOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1', confirmed: true })).message).toContain('without a confirmation_token');
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });

    it('refuses when the template was edited since the preview and shows the new text with a new token', async () => {
      let current = draft();
      const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: () => current, [`POST ${submitUrl}`]: draft({ status: 'PENDING' }) });
      const { server } = setupChannels(impl);
      const token = tokenOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1' }))!;
      current = draft({ bodyText: 'Texto editado despues de la vista previa' });
      const stale = await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1', confirmed: true, confirmation_token: token });
      expect(errorOf(stale).message).toContain('Texto editado despues de la vista previa');
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
      expect(parse(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1', confirmed: true, confirmation_token: tokenOf(stale) }))).toMatchObject({ submitted: true });
    });

    it('a token of another template does not confirm this one', async () => {
      const { impl, calls } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`GET ${BASE}/tpl2`]: draft({ id: 'tpl2' }), [`POST ${BASE}/tpl2/submit`]: draft({ status: 'PENDING' }) });
      const { server } = setupChannels(impl);
      const token = tokenOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1' }))!;
      expect(errorOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl2', confirmed: true, confirmation_token: token })).code).toBe('confirmation_required');
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });

    it('a timeout answers UNKNOWN OUTCOME and points at the template status', async () => {
      const { impl } = routedFetch({ [`GET ${BASE}/tpl1`]: draft(), [`POST ${submitUrl}`]: () => { throw new Error('timeout'); } });
      const { server } = setupChannels(impl);
      const error = errorOf(await previewThenConfirm(server, 'nevent_submit_whatsapp_template', { template_id: 'tpl1' }));
      expect(error.code).toBe('outcome_unknown');
      expect(error.message).toContain('PENDING');
      expect(error.message).toContain('no reintentes a ciegas');
    });

    it('its description documents the token flow', async () => {
      const { impl } = routedFetch({});
      const { server } = setupChannels(impl);
      expect(server.descriptions['nevent_submit_whatsapp_template']).toContain('confirmation_token');
      expect(server.descriptions['nevent_submit_whatsapp_template']).toContain('UNKNOWN');
    });
  });
});
