/**
 * nevent_manage_labels, nevent_update_contact, nevent_manage_segment (writes);
 * nevent_segment_analysis, nevent_import_status (reads).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, USER_ID, routedFetch, setupOps, parse, errorOf, status } from './helpers/coverage-harness.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const LABEL = 'lbl1';
const SEG = 'seg1';

describe('nevent_manage_labels', () => {
  it('create POSTs /labels with the value and projects the label', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/labels`]: { id: LABEL, value: 'VIP', color: null, tenant: 't', createdBy: 'u' },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_manage_labels', { action: 'create', value: 'VIP' })) as Json;
    expect(calls[0]!.body).toEqual({ value: 'VIP' });
    expect(out.label).toEqual({ id: LABEL, value: 'VIP', color: null });
    expect(out.label).not.toHaveProperty('createdBy');
  });

  it('assign addresses the item as {type}:::{id} and sends the label id', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/labels/assign/users:::${USER_ID}`]: {} });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke('nevent_manage_labels', { action: 'assign', label_id: LABEL, entity_type: 'users', entity_id: USER_ID })
    ) as Json;
    expect(calls[0]!.body).toEqual({ labelId: LABEL });
    expect(out).toMatchObject({ done: true, action: 'assign', label_id: LABEL, entity_type: 'users', entity_id: USER_ID });
  });

  it('unassign DELETEs /labels/assign/{type}:::{id}/{labelId}', async () => {
    const { impl, calls } = routedFetch({ [`DELETE ${API}/labels/assign/events:::e1/${LABEL}`]: {} });
    const { server } = setupOps(impl);
    await server.invoke('nevent_manage_labels', { action: 'unassign', label_id: LABEL, entity_type: 'events', entity_id: 'e1' });
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.body).toBeUndefined();
  });

  it('names the missing or stray parameter before calling nev-api', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_manage_labels', { action: 'create' })).code).toBe('param_required');
    const stray = errorOf(await server.invoke('nevent_manage_labels', { action: 'create', value: 'x', label_id: 'l' }));
    expect(stray).toMatchObject({ code: 'param_not_applicable', param: 'label_id' });
    expect(errorOf(await server.invoke('nevent_manage_labels', { action: 'assign', label_id: 'l' })).param).toBe('entity_type');
    expect(calls).toHaveLength(0);
  });

  it('a label or item of another organization is a 404 from nev-api', async () => {
    const { impl } = routedFetch({ [`POST ${API}/labels/assign/users:::${USER_ID}`]: status(404, { message: 'Label not found' }) });
    const { server } = setupOps(impl);
    const error = errorOf(
      await server.invoke('nevent_manage_labels', { action: 'assign', label_id: LABEL, entity_type: 'users', entity_id: USER_ID })
    );
    expect(error.type).toBe('not_found');
  });
});

describe('nevent_update_contact', () => {
  const base = `${API}/users/${USER_ID}/admin`;

  it('maps personal data to nev-api names, only the fields sent', async () => {
    const { impl, calls } = routedFetch({ [`PATCH ${base}/personal-data`]: {} });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke('nevent_update_contact', {
        user_id: USER_ID,
        personal_data: { name: 'Ana', phone: '+34600111222', birth_date: '1990-05-17', gender: 'female' },
      })
    ) as Json;
    expect(calls[0]!.method).toBe('PATCH');
    expect(calls[0]!.body).toEqual({ name: 'Ana', phone: '+34600111222', birthDate: '1990-05-17', genre: 'female' });
    expect(out).toEqual({ done: true, user_id: USER_ID, applied: ['personal_data'] });
    // the values are never echoed
    expect(JSON.stringify(out)).not.toContain('Ana');
    expect(JSON.stringify(out)).not.toContain('+346');
  });

  it('sets custom fields with nev-api names', async () => {
    const { impl, calls } = routedFetch({ [`PUT ${base}/custom-fields`]: {} });
    const { server } = setupOps(impl);
    await server.invoke('nevent_update_contact', {
      user_id: USER_ID,
      custom_fields: [{ property_definition_id: 'prop1', value: 'Techno' }],
    });
    expect(calls[0]!.body).toEqual({ customFields: [{ propertyDefinitionId: 'prop1', rawValue: 'Techno' }] });
  });

  it('consent changes change nothing without confirmed, and do not echo values', async () => {
    const { impl, calls } = routedFetch({ [`PUT ${base}/communication-preferences`]: {} });
    const { server } = setupOps(impl);
    const refused = errorOf(
      await server.invoke('nevent_update_contact', { user_id: USER_ID, communication_preferences: { email: false, sms: false } })
    );
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('email consent DISABLED');
    expect(calls).toHaveLength(0);

    const out = parse(
      await server.invoke('nevent_update_contact', {
        user_id: USER_ID,
        communication_preferences: { email: false, whatsapp: false },
        confirmed: true,
      })
    ) as Json;
    expect(calls[0]!.body).toEqual({ email: false, whatsappOptedIn: false });
    expect(out.applied).toEqual(['communication_preferences']);
  });

  it('clearing a value needs confirmation too', async () => {
    const { impl, calls } = routedFetch({ [`PATCH ${base}/personal-data`]: {} });
    const { server } = setupOps(impl);
    const refused = errorOf(await server.invoke('nevent_update_contact', { user_id: USER_ID, personal_data: { phone: '' } }));
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('CLEARS');
    expect(calls).toHaveLength(0);
    await server.invoke('nevent_update_contact', { user_id: USER_ID, personal_data: { phone: '' }, confirmed: true });
    expect(calls[0]!.body).toEqual({ phone: '' });
  });

  it('reports what was applied when a later section fails', async () => {
    const { impl } = routedFetch({
      [`PATCH ${base}/personal-data`]: {},
      [`PUT ${base}/custom-fields`]: status(400, { message: 'Invalid value for field', code: 'invalid_custom_field' }),
    });
    const { server } = setupOps(impl);
    const error = errorOf(
      await server.invoke('nevent_update_contact', {
        user_id: USER_ID,
        personal_data: { name: 'Ana' },
        custom_fields: [{ property_definition_id: 'p', value: 'x' }],
        communication_preferences: { push: false },
        confirmed: true,
      })
    );
    expect(error.code).toBe('invalid_custom_field');
    expect(error.message).toContain('Already applied before this failure: personal_data');
    expect(error.message).toContain('Not applied: custom_fields, communication_preferences');
  });

  it('refuses an empty request and an empty section', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_update_contact', { user_id: USER_ID })).code).toBe('nothing_to_update');
    expect(errorOf(await server.invoke('nevent_update_contact', { user_id: USER_ID, personal_data: {} })).code).toBe('empty_personal_data');
    expect(errorOf(await server.invoke('nevent_update_contact', { user_id: USER_ID, communication_preferences: {} })).code).toBe('empty_preferences');
    expect(calls).toHaveLength(0);
  });

  it('a contact of another organization is a 404', async () => {
    const { impl } = routedFetch({ [`PATCH ${base}/personal-data`]: status(404, { message: 'User not found' }) });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_update_contact', { user_id: USER_ID, personal_data: { name: 'A' } })).type).toBe('not_found');
  });
});

describe('nevent_manage_segment', () => {
  it('clone POSTs name, label and description and projects the copy', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/segments/${SEG}/clone`]: { id: 'seg2', name: 'Copy', label: 'L', status: 'ACTIVE', definition: { big: true }, tenantId: 't' },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_manage_segment', { action: 'clone', segment_id: SEG, name: 'Copy', label: 'L' })) as Json;
    expect(calls[0]!.body).toEqual({ name: 'Copy', label: 'L' });
    expect(out.segment).toEqual({ id: 'seg2', name: 'Copy', label: 'L', status: 'ACTIVE' });
  });

  it('clone needs a name; refresh refuses clone params', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_manage_segment', { action: 'clone', segment_id: SEG })).code).toBe('name_required');
    expect(errorOf(await server.invoke('nevent_manage_segment', { action: 'refresh', segment_id: SEG, name: 'x' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('refresh POSTs /refresh and reports only the number of tables', async () => {
    const { impl } = routedFetch({
      [`POST ${API}/segments/${SEG}/refresh`]: { success: true, message: 'Analytics refresh triggered successfully', tables: ['users', 'events'], segmentId: SEG },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_manage_segment', { action: 'refresh', segment_id: SEG })) as Json;
    expect(out).toMatchObject({ done: true, action: 'refresh', segment_id: SEG, tables_refreshed: 2 });
  });
});

describe('nevent_segment_analysis (READ)', () => {
  it('overlap POSTs /segments/compare with the two ids in the query and projects the figures', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/segments/compare`]: {
        segment1: { segmentId: 'a', segmentName: 'A', totalUsers: 10, extra: 1 },
        segment2: { segmentId: 'b', segmentName: 'B', totalUsers: 20 },
        commonUserCount: 5,
        uniqueToSegment1Count: 5,
        uniqueToSegment2Count: 15,
        overlapPercentage: 25.0,
      },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_segment_analysis', { view: 'overlap', segment_id: 'a', other_segment_id: 'b' })) as Json;
    expect(calls[0]!.url.searchParams.get('segmentId1')).toBe('a');
    expect(calls[0]!.url.searchParams.get('segmentId2')).toBe('b');
    expect(calls[0]!.body).toBeUndefined();
    expect(out.data.commonUserCount).toBe(5);
    expect(out.data.segment1).toEqual({ segmentId: 'a', segmentName: 'A', totalUsers: 10 });
  });

  it('overlap states that nev-api only intersects the first 100 contacts of each segment', async () => {
    const { impl } = routedFetch({
      [`POST ${API}/segments/compare`]: {
        segment1: { segmentId: 'a', segmentName: 'A', totalUsers: 100 },
        segment2: { segmentId: 'b', segmentName: 'B', totalUsers: 100 },
        commonUserCount: 0,
        uniqueToSegment1Count: 100,
        uniqueToSegment2Count: 100,
        overlapPercentage: 0,
      },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_segment_analysis', { view: 'overlap', segment_id: 'a', other_segment_id: 'b' })) as Json;
    expect(out.note).toContain('primeros 100 contactos de cada segmento, no sobre la audiencia completa');
    expect(out.note).toContain('first 100 contacts');
  });

  it('the description states the 100-contact limit and no longer sells overlap as a send de-duplication', () => {
    const { server } = setupOps(routedFetch({}).impl);
    const description = server.descriptions['nevent_segment_analysis']!;
    expect(description).toContain('FIRST 100 contacts');
    expect(description).not.toContain('avoid sending the same people');
  });

  it('the usage view carries no sampling note', async () => {
    const { impl } = routedFetch({ [`GET ${API}/segments/a/usage`]: { segmentId: 'a', totalCampaignCount: 0, activeCampaignCount: 0, campaigns: [] } });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_segment_analysis', { view: 'usage', segment_id: 'a' })) as Json;
    expect(out.note).toBeUndefined();
  });

  it('usage lists the campaigns that use the segment', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/segments/a/usage`]: {
        segmentId: 'a',
        totalCampaignCount: 2,
        activeCampaignCount: 1,
        campaigns: [{ campaignId: 'c1', campaignName: 'X', status: 'SCHEDULED', scheduledTime: '2026-12-20T10:00:00', internal: 1 }],
      },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_segment_analysis', { view: 'usage', segment_id: 'a' })) as Json;
    expect(out.data.activeCampaignCount).toBe(1);
    expect(out.data.campaigns.items[0]).toEqual({ campaignId: 'c1', campaignName: 'X', status: 'SCHEDULED', scheduledTime: '2026-12-20T10:00:00' });
  });

  it('overlap needs the second segment; usage refuses it', async () => {
    const { impl } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_segment_analysis', { view: 'overlap', segment_id: 'a' })).code).toBe('other_segment_id_required');
    expect(errorOf(await server.invoke('nevent_segment_analysis', { view: 'usage', segment_id: 'a', other_segment_id: 'b' })).code).toBe('param_not_applicable');
  });
});

describe('nevent_import_status (READ)', () => {
  const job = {
    id: 'j1',
    status: 'COMPLETED',
    filename: 'fans.csv',
    createdAt: '2026-12-02T10:00:00',
    successfulImports: 90,
    failedImports: 10,
    totalImports: 100,
    failedCsvUrl: 'https://s3.example/signed-url-with-pii.csv',
    rejectedCount: 10,
    syncStatus: 'READY',
    syncLastError: 'internal stack',
    issues: [{ code: 'INVALID_EMAIL', category: 'DATA', field: 'email', occurrences: 3, rows: [2, 5, 9], message: 'Email no válido', params: { value: 'ana@x.com' } }],
    validationErrors: [{ headerName: 'email', errorMessage: 'bad: ana@x.com', occurrences: 3 }],
  };

  it('history is projected: counts and reasons, no file URLs, no row values', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/users/load/history`]: { jobs: [job], total: 1 } });
    const { server } = setupOps(impl);
    const text = JSON.stringify(await server.invoke('nevent_import_status', {}));
    const out = JSON.parse(JSON.parse(text).content[0].text) as Json;
    expect(calls[0]!.url.searchParams.get('page')).toBe('0');
    expect(calls[0]!.url.searchParams.get('size')).toBe('10');
    const item = out.imports[0];
    expect(item).toMatchObject({ id: 'j1', status: 'COMPLETED', successfulImports: 90, failedImports: 10, rejectedCount: 10, syncStatus: 'READY' });
    expect(item.issues.items[0]).toEqual({ code: 'INVALID_EMAIL', category: 'DATA', field: 'email', occurrences: 3, message: 'Email no válido', rows: [2, 5, 9] });
    expect(item.validationErrors.items[0]).toEqual({ headerName: 'email', occurrences: 3 });
    expect(text).not.toContain('signed-url-with-pii');
    expect(text).not.toContain('ana@x.com');
    expect(text).not.toContain('internal stack');
    expect(out.note).toContain('personal data');
  });

  it('status reads one job and needs job_id', async () => {
    const { impl } = routedFetch({ [`GET ${API}/users/load/j1/status`]: { state: 'PROCESSING', recordsTotal: 100, recordsOK: 40, recordsKO: 1, hidden: 1 } });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_import_status', { view: 'status', job_id: 'j1' })) as Json;
    expect(out.data).toEqual({ state: 'PROCESSING', recordsTotal: 100, recordsOK: 40, recordsKO: 1 });
    expect(errorOf(await server.invoke('nevent_import_status', { view: 'status' })).code).toBe('job_id_required');
    expect(errorOf(await server.invoke('nevent_import_status', { view: 'history', job_id: 'j1' })).code).toBe('param_not_applicable');
  });

  it('a job of another tenant is a 404', async () => {
    const { impl } = routedFetch({ [`GET ${API}/users/load/j9/status`]: status(404, { message: 'Job not found' }) });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_import_status', { view: 'status', job_id: 'j9' })).type).toBe('not_found');
  });
});
