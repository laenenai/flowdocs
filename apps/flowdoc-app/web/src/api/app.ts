import { apiRequest, requireBody } from './client';

export type Person = { id: string; label: string; detail: string };
export type Member = Person & {
  role: 'owner' | 'member';
  addedAt: string;
};
export type AppCommand = {
  id: string;
  label: string;
  hint: string;
  keywords: string[];
  text: string;
};

export type DocumentMembers = {
  members: Member[];
  canManage: boolean;
};

function documentPath(documentId: string, suffix: string): string {
  return `/bff/documents/${encodeURIComponent(documentId)}/${suffix}`;
}

export async function searchPeople(
  query: string,
  signal?: AbortSignal,
): Promise<Person[]> {
  const payload = await apiRequest<{ people: Person[] }>(
    `/bff/people?q=${encodeURIComponent(query)}`,
    { signal },
  );
  return requireBody(payload).people;
}

export async function bootstrapMembers(
  documentId: string,
): Promise<DocumentMembers> {
  const payload = await apiRequest<DocumentMembers>(
    documentPath(documentId, 'members/bootstrap'),
    { method: 'POST' },
  );
  return requireBody(payload);
}

export async function listMembers(
  documentId: string,
): Promise<DocumentMembers> {
  const payload = await apiRequest<DocumentMembers>(
    documentPath(documentId, 'members'),
  );
  return requireBody(payload);
}

export async function addMember(
  documentId: string,
  personId: string,
): Promise<Member> {
  const payload = await apiRequest<{ member: Member }>(
    documentPath(documentId, 'members'),
    { method: 'POST', body: JSON.stringify({ personId }) },
  );
  return requireBody(payload).member;
}

export async function removeMember(
  documentId: string,
  personId: string,
): Promise<void> {
  return apiRequest<void>(
    documentPath(
      documentId,
      `members/${encodeURIComponent(personId)}`,
    ),
    { method: 'DELETE' },
  );
}

export async function searchMentionCandidates(
  documentId: string,
  query: string,
  signal?: AbortSignal,
): Promise<Person[]> {
  const payload = await apiRequest<{ people: Person[] }>(
    documentPath(documentId, `mentions?q=${encodeURIComponent(query)}`),
    { signal },
  );
  return requireBody(payload).people;
}

export async function listCommands(signal?: AbortSignal): Promise<AppCommand[]> {
  const payload = await apiRequest<{ commands: AppCommand[] }>('/bff/commands', {
    signal,
  });
  return requireBody(payload).commands;
}
