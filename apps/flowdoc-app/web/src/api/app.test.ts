import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './client';
import {
  addMember,
  bootstrapMembers,
  listCommands,
  listMembers,
  removeMember,
  searchMentionCandidates,
  searchPeople,
  type AppCommand,
  type Member,
  type Person,
} from './app';

const fetchMock = vi.fn();

const ada: Person = {
  id: 'ada@example.test',
  label: 'Ada Lovelace',
  detail: 'Legal',
};

const owner: Member = {
  ...ada,
  role: 'owner',
  addedAt: '2026-12-09T09:00:00Z',
};

const command: AppCommand = {
  id: 'insert-date',
  label: 'Insert date',
  hint: 'Today',
  keywords: ['date', 'today'],
  text: '2026-12-09',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('app data API', () => {
  it('searchPeople encodes the query, forwards abort, and unwraps people', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ people: [ada] }));
    const controller = new AbortController();

    await expect(
      searchPeople('Ada & Bob/Legal', controller.signal),
    ).resolves.toEqual([ada]);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/people?q=Ada%20%26%20Bob%2FLegal');
    expect(init.signal).toBe(controller.signal);
    expect(init.credentials).toBe('same-origin');
    expect(init.headers.get('authorization')).toBeNull();
  });

  it('bootstrapMembers POSTs to the encoded document route and unwraps the state', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ members: [owner], canManage: true }),
    );

    await expect(bootstrapMembers('doc / 1')).resolves.toEqual({
      members: [owner],
      canManage: true,
    });

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/documents/doc%20%2F%201/members/bootstrap');
    expect(init.method).toBe('POST');
  });

  it('listMembers unwraps members and canManage', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ members: [owner], canManage: false }),
    );

    await expect(listMembers('doc-1')).resolves.toEqual({
      members: [owner],
      canManage: false,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/bff/documents/doc-1/members',
    );
  });

  it('addMember accepts the exact Go member shape and POSTs personId', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          member: {
            id: 'ada@example.test',
            label: 'Ada Lovelace',
            detail: 'Legal',
            role: 'owner',
            addedAt: '2026-12-09T09:00:00Z',
          },
        },
        201,
      ),
    );

    const member = await addMember('doc/1', 'ada@example.test');

    expect(member).toEqual(owner);
    expect(member.id).toBe('ada@example.test');
    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/documents/doc%2F1/members');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ personId: 'ada@example.test' });
  });

  it('removeMember accepts 204 and encodes both ids', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(removeMember('doc / 1', 'ada/legal')).resolves.toBeUndefined();

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/documents/doc%20%2F%201/members/ada%2Flegal');
    expect(init.method).toBe('DELETE');
  });

  it('searchMentionCandidates encodes the document and query and forwards abort', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ people: [ada] }));
    const controller = new AbortController();

    await expect(
      searchMentionCandidates('doc/1', 'Ada & Bob', controller.signal),
    ).resolves.toEqual([ada]);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/documents/doc%2F1/mentions?q=Ada%20%26%20Bob');
    expect(init.signal).toBe(controller.signal);
  });

  it('listCommands forwards abort and unwraps commands', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ commands: [command] }));
    const controller = new AbortController();

    await expect(listCommands(controller.signal)).resolves.toEqual([command]);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/commands');
    expect(init.signal).toBe(controller.signal);
  });

  it('propagates non-2xx responses as ApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'NotAMember' }, 403),
    );

    const rejection = searchMentionCandidates('doc-1', 'Ada').then(
      () => null,
      (error: unknown) => error,
    );
    const error = await rejection;

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect((error as ApiError).message).toBe('NotAMember');
  });
});
