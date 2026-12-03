/**
 * nevent_audience_reach, nevent_list_custom_fields, nevent_list_labels.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { getToolOperationType } from '../config/operation-mode.js';
import { API, DATA, routedFetch, setupCoverage, parse, errorOf, status, dataEnvelope } from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;
const SEG1 = 'a'.repeat(24);
const SEG2 = 'b'.repeat(24);
const DEF = { stanzas: [{ criteria: [{ criterion_id: 'total_spent', operator: 'gt', value: 100 }] }] };

describe('audience tools: registration', () => {
  it('are READ, read-only and carry "Also known as"', () => {
    const { server } = setupCoverage(routedFetch({}).impl);
    for (const t of ['nevent_audience_reach', 'nevent_list_custom_fields', 'nevent_list_labels']) {
      expect(getToolOperationType(t)).toBe('READ');
      expect(server.annotations[t]).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(server.descriptions[t]).toMatch(/Also known as/);
    }
  });
});

describe('nevent_audience_reach', () => {
  it('resolves saved segments, adds inline definitions and POSTs one audience-preview', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/segments/${SEG1}`]: { id: SEG1, definition: DEF },
      [`POST ${DATA}/segments/audience-preview`]: { success: true, unique_total: 500, eligible: { email: 400, sms: 100, push: 50 }, eligible_any_channel: 420 },
    });
    const { server } = setupCoverage(impl);
    const out = parse(
      await server.invoke('nevent_audience_reach', { segment_ids: [SEG1], definitions: [DEF], channels: ['EMAIL', 'SMS'], consent_mode: 'TRANSACTIONAL' })
    ) as Json;
    const post = calls.find((c) => c.method === 'POST')!;
    const body = post.body as Json;
    expect(body.definitions).toHaveLength(2);
    expect(body.channels).toEqual(['EMAIL', 'SMS']);
    expect(body.consent_mode).toBe('TRANSACTIONAL');
    // ids are generated for stanzas and criteria
    expect(body.definitions[1].stanzas[0].id).toBeTruthy();
    expect(body.definitions[1].stanzas[0].criteria[0].id).toBeTruthy();
    expect(out.reach.unique_total).toBe(500);
    expect(out.reach.success).toBeUndefined();
    expect(out.segments_combined).toEqual({ saved: 1, inline: 1 });
  });

  it('defaults to every channel and MARKETING consent', async () => {
    const { impl, calls } = routedFetch({ [`POST ${DATA}/segments/audience-preview`]: { success: true, unique_total: 1 } });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_audience_reach', { definitions: [DEF] });
    expect(calls[0]!.body).toMatchObject({ channels: ['EMAIL', 'SMS', 'PUSH'], consent_mode: 'MARKETING' });
  });

  it('requires at least one segment and at most 20', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_audience_reach', {})).code).toBe('segments_required');
    const ids = Array.from({ length: 15 }, (_, i) => String(i).padStart(24, '0'));
    expect(errorOf(await server.invoke('nevent_audience_reach', { segment_ids: ids, definitions: Array(6).fill(DEF) })).code).toBe('too_many_segments');
    expect(impl).not.toHaveBeenCalled();
  });

  it('explains a saved segment without a definition', async () => {
    const { impl } = routedFetch({ [`GET ${API}/segments/${SEG2}`]: { id: SEG2, definition: null } });
    const { server } = setupCoverage(impl);
    const error = errorOf(await server.invoke('nevent_audience_reach', { segment_ids: [SEG2] }));
    expect(error.code).toBe('segment_without_definition');
    expect(error.message).toContain(SEG2);
  });

  it('relays a data-api validation error', async () => {
    const { impl } = routedFetch({
      [`POST ${DATA}/segments/audience-preview`]: status(400, { success: false, error: { code: 'INVALID_DEFINITIONS', message: 'bad' } }),
    });
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_audience_reach', { definitions: [DEF] })).code).toBe('INVALID_DEFINITIONS');
  });
});

describe('nevent_list_custom_fields', () => {
  it('definitions reads /properties?onlyCustomFields=true', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/properties`]: [{ id: 'p1', name: 'genre', dataType: 'TEXT', propertyType: 'CUSTOM', description: 'd', tenantId: 't', validators: [] }],
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_custom_fields', {})) as Json;
    expect(calls[0]!.url.searchParams.get('onlyCustomFields')).toBe('true');
    expect(out.fields.items[0]).toEqual({ id: 'p1', name: 'genre', dataType: 'TEXT', propertyType: 'CUSTOM', validators: [], description: 'd' });
  });

  it('usage reads nev-data-api /custom-fields/properties', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/custom-fields/properties`]: { success: true, custom_fields: [{ property_name: 'genre', data_type: 'TEXT', display_name: 'Genre', total_records: 42 }] },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_custom_fields', { view: 'usage' })) as Json;
    expect(calls[0]!.url.origin).toBe(DATA);
    expect(out.fields.items[0].total_records).toBe(42);
  });

  it('values reads one field with limit, and explains an unknown field', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/custom-fields/properties/genre`]: { success: true, field: { property_name: 'genre', sample_values: ['rock'] } },
      [`GET ${DATA}/custom-fields/properties/nope`]: { success: true, field: null },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_custom_fields', { view: 'values', property_name: 'genre', limit: 5 })) as Json;
    expect(calls[0]!.url.searchParams.get('limit')).toBe('5');
    expect(out.field.sample_values).toEqual(['rock']);
    expect(errorOf(await server.invoke('nevent_list_custom_fields', { view: 'values', property_name: 'nope' })).code).toBe('field_not_found');
  });

  it('validates view params', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_list_custom_fields', { view: 'values' })).code).toBe('property_name_required');
    expect(errorOf(await server.invoke('nevent_list_custom_fields', { view: 'usage', limit: 3 })).code).toBe('param_not_applicable');
  });
});

describe('nevent_list_labels', () => {
  it('lists labels with search, paging and tenantOnly', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/labels`]: { content: [{ id: 'l1', value: 'VIP', color: '#fff', description: 'd', createdBy: 'x' }], page: 0, totalElements: 1, totalPages: 1 },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_labels', { search: 'vip', tenant_only: true, page_size: 5 })) as Json;
    const q = calls[0]!.url.searchParams;
    expect([q.get('search'), q.get('tenantOnly'), q.get('size')]).toEqual(['vip', 'true', '5']);
    expect(out.labels).toEqual([{ id: 'l1', value: 'VIP', color: '#fff', description: 'd' }]);
  });

  it.each([
    ['users', 'users', { content: [{ id: 'u', name: 'Ana', email: 'a@x', extra: 1 }], number: 0 }, { id: 'u', name: 'Ana', email: 'a@x' }],
    ['campaigns', 'campaigns', { content: [{ id: 'c', name: 'C', status: 'SENT', html: '<big/>' }] }, { id: 'c', name: 'C', status: 'SENT' }],
    ['events', 'events', { content: [{ id: 'e', description: { name: 'Fest', passphrase: 'p' }, venue: { startDate: 's' } }] }, { id: 'e', name: 'Fest', startDate: 's' }],
  ])('%s reads /labels/{id}/%s', async (view, path, body, expectedRow) => {
    const { impl, calls } = routedFetch({ [`GET ${API}/labels/l1/${path}`]: body });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_labels', { view, label_id: 'l1' })) as Json;
    expect(calls[0]!.url.pathname).toBe(`/labels/l1/${path}`);
    expect(out.items[0]).toEqual(expectedRow);
  });

  it('segments reads /labels/{id}/segments', async () => {
    const { impl } = routedFetch({ [`GET ${API}/labels/l1/segments`]: [{ id: 's', name: 'S', estimatedCount: 3, definition: {} }] });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_labels', { view: 'segments', label_id: 'l1' })) as Json;
    expect(out.segments.items[0]).toEqual({ id: 's', name: 'S', estimatedCount: 3 });
  });

  it('validates view params', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_list_labels', { view: 'users' })).code).toBe('label_id_required');
    expect(errorOf(await server.invoke('nevent_list_labels', { label_id: 'l1' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_list_labels', { view: 'users', label_id: 'l1', search: 'x' })).code).toBe('param_not_applicable');
  });
});
