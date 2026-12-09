// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchPeople, type Member, type Person } from '../api/app';
import { MembersDialog } from './MembersDialog';
import { useDocumentMembers } from './useDocumentMembers';

vi.mock('../api/app', () => ({ searchPeople: vi.fn() }));
vi.mock('./useDocumentMembers', () => ({ useDocumentMembers: vi.fn() }));

const searchPeopleMock = vi.mocked(searchPeople);
const useDocumentMembersMock = vi.mocked(useDocumentMembers);
const addMock = vi.fn(async (_personId: string) => undefined);
const removeMock = vi.fn(async (_personId: string) => undefined);
const refreshMock = vi.fn(async () => undefined);
const onCloseMock = vi.fn();

const owner: Member = {
  id: 'ada@example.test',
  label: 'Ada Lovelace',
  detail: 'Legal',
  role: 'owner',
  addedAt: '2026-12-09T09:00:00Z',
};

const reviewer: Member = {
  id: 'grace@example.test',
  label: 'Grace Hopper',
  detail: 'Engineering',
  role: 'member',
  addedAt: '2026-12-09T10:00:00Z',
};

const candidate: Person = {
  id: 'katherine@example.test',
  label: 'Katherine Johnson',
  detail: 'Research',
};

function membersState(
  overrides: Partial<ReturnType<typeof useDocumentMembers>> = {},
): ReturnType<typeof useDocumentMembers> {
  return {
    members: [owner, reviewer],
    canManage: true,
    isMember: true,
    loading: false,
    error: null,
    refresh: refreshMock,
    add: addMock,
    remove: removeMock,
    ...overrides,
  };
}

function renderDialog(
  state: Partial<ReturnType<typeof useDocumentMembers>> = {},
  open = true,
) {
  useDocumentMembersMock.mockReturnValue(membersState(state));
  return render(
    <MembersDialog
      open={open}
      onClose={onCloseMock}
      documentId="doc-1"
      currentPersonId={owner.id}
    />,
  );
}

beforeEach(() => {
  searchPeopleMock.mockReset().mockResolvedValue([]);
  useDocumentMembersMock.mockReset();
  addMock.mockReset().mockResolvedValue(undefined);
  removeMock.mockReset().mockResolvedValue(undefined);
  refreshMock.mockReset().mockResolvedValue(undefined);
  onCloseMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MembersDialog', () => {
  it('renders nothing while closed', () => {
    const { container } = renderDialog({}, false);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders an accessible dialog with member details and closes on request', () => {
    renderDialog();

    const dialog = screen.getByRole('dialog', { name: 'Document members' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('Legal')).toBeTruthy();
    expect(screen.getByText('owner')).toBeTruthy();
    expect(screen.getByText('Grace Hopper')).toBeTruthy();
    expect(screen.getByText('Engineering')).toBeTruthy();
    expect(screen.getByText('member')).toBeTruthy();
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.getAllByText('You')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onCloseMock).toHaveBeenCalledTimes(1);
  });

  it('hides member management controls from a non-owner', () => {
    renderDialog({ canManage: false });

    expect(screen.queryByLabelText('Search people')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  });

  it('shows the add picker and remove buttons to an owner', () => {
    renderDialog({ canManage: true });

    expect(screen.getByLabelText('Search people')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(2);
  });

  it('searches people, filters current members, and adds a selected person', async () => {
    searchPeopleMock.mockResolvedValue([owner, reviewer, candidate]);
    renderDialog();

    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'a' },
    });

    await screen.findByRole('button', { name: 'Add Katherine Johnson' });
    expect(screen.queryByRole('button', { name: 'Add Ada Lovelace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add Grace Hopper' })).toBeNull();
    expect(searchPeopleMock).toHaveBeenCalledWith('a', expect.any(AbortSignal));

    fireEvent.click(screen.getByRole('button', { name: 'Add Katherine Johnson' }));
    await waitFor(() => expect(addMock).toHaveBeenCalledWith(candidate.id));
  });

  it('removes the selected member', async () => {
    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Grace Hopper' }));

    await waitFor(() => expect(removeMock).toHaveBeenCalledWith(reviewer.id));
    expect(removeMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'That person is already a document member.',
    'The last owner cannot be removed.',
    'You are not a member of this document.',
  ])('shows the server error copy: %s', (message) => {
    renderDialog({ error: message });

    expect(screen.getByRole('alert').textContent).toBe(message);
  });

  it('renders loading and empty member states', () => {
    const { rerender } = renderDialog({ members: [], loading: true });
    expect(screen.getByText('Loading members…').getAttribute('role')).toBe(
      'status',
    );

    useDocumentMembersMock.mockReturnValue(
      membersState({ members: [], loading: false }),
    );
    rerender(
      <MembersDialog
        open
        onClose={onCloseMock}
        documentId="doc-1"
        currentPersonId={owner.id}
      />,
    );
    expect(screen.getByText('No document members.').getAttribute('role')).toBe(
      'status',
    );
  });

  it('announces searching and no-results updates politely', async () => {
    let resolveSearch!: (people: Person[]) => void;
    searchPeopleMock.mockImplementationOnce(
      () =>
        new Promise<Person[]>((resolve) => {
          resolveSearch = resolve;
        }),
    );
    renderDialog();
    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'nobody' },
    });

    expect(screen.getByRole('status').textContent).toBe('Searching…');

    await act(async () => {
      resolveSearch([]);
      await Promise.resolve();
    });
    expect(screen.getByRole('status').textContent).toBe('No people found.');
  });

  it('aborts stale searches and ignores their responses', async () => {
    let resolveFirst!: (people: Person[]) => void;
    let resolveSecond!: (people: Person[]) => void;
    const signals: AbortSignal[] = [];
    searchPeopleMock
      .mockImplementationOnce(
        (_query, signal) =>
          new Promise<Person[]>((resolve) => {
            signals.push(signal as AbortSignal);
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        (_query, signal) =>
          new Promise<Person[]>((resolve) => {
            signals.push(signal as AbortSignal);
            resolveSecond = resolve;
          }),
      );
    renderDialog();

    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'g' },
    });
    await waitFor(() => expect(searchPeopleMock).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'gr' },
    });
    await waitFor(() => expect(searchPeopleMock).toHaveBeenCalledTimes(2));

    expect(signals[0].aborted).toBe(true);
    await act(async () => {
      resolveSecond([candidate]);
      await Promise.resolve();
    });
    expect(screen.getByText('Katherine Johnson')).toBeTruthy();

    await act(async () => {
      resolveFirst([
        { id: 'stale@example.test', label: 'Stale Result', detail: 'Old query' },
      ]);
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale Result')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add Stale Result' })).toBeNull();
  });

  it('aborts an in-flight search when unmounted', async () => {
    let signal: AbortSignal | undefined;
    searchPeopleMock.mockImplementationOnce(
      (_query, requestSignal) =>
        new Promise<Person[]>(() => {
          signal = requestSignal;
        }),
    );
    const { unmount } = renderDialog();

    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'grace' },
    });
    await waitFor(() => expect(searchPeopleMock).toHaveBeenCalledTimes(1));
    unmount();

    expect(signal?.aborted).toBe(true);
  });

  it('moves focus to the first control when opened', () => {
    renderDialog();

    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Close' }),
    );
  });

  it('confines Tab and Shift+Tab to the dialog controls', () => {
    renderDialog();
    const close = screen.getByRole('button', { name: 'Close' });
    const last = screen.getByLabelText('Search people');

    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('closes when Escape is pressed', () => {
    renderDialog();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(onCloseMock).toHaveBeenCalledTimes(1);
  });

  it('closes when the backdrop is clicked but not when the dialog is clicked', () => {
    const { container } = renderDialog();
    const overlay = container.querySelector('.app-members-overlay');
    expect(overlay).not.toBeNull();

    fireEvent.click(screen.getByRole('dialog'));
    expect(onCloseMock).not.toHaveBeenCalled();
    fireEvent.click(overlay as Element);

    expect(onCloseMock).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the opener when closed', () => {
    const opener = render(<button type="button">Open members</button>).getByRole(
      'button',
      { name: 'Open members' },
    );
    opener.focus();
    const { rerender } = renderDialog();
    expect(document.activeElement).not.toBe(opener);

    rerender(
      <MembersDialog
        open={false}
        onClose={onCloseMock}
        documentId="doc-1"
        currentPersonId={owner.id}
      />,
    );

    expect(document.activeElement).toBe(opener);
  });

  it('returns focus to the opener when unmounted', () => {
    const opener = render(<button type="button">Open members</button>).getByRole(
      'button',
      { name: 'Open members' },
    );
    opener.focus();
    const { unmount } = renderDialog();
    expect(document.activeElement).not.toBe(opener);

    unmount();

    expect(document.activeElement).toBe(opener);
  });

  it('disables add and prevents duplicate submission while add is pending', async () => {
    let resolveAdd!: () => void;
    addMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveAdd = () => resolve(undefined);
        }),
    );
    searchPeopleMock.mockResolvedValue([candidate]);
    renderDialog();
    fireEvent.change(screen.getByLabelText('Search people'), {
      target: { value: 'katherine' },
    });
    const addButton = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Add Katherine Johnson',
    });

    fireEvent.click(addButton);
    expect(addButton.disabled).toBe(true);
    fireEvent.click(addButton);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock).toHaveBeenCalledWith(candidate.id);

    await act(async () => {
      resolveAdd();
      await Promise.resolve();
    });
    expect(addButton.disabled).toBe(false);
  });

  it('disables remove and prevents duplicate submission while remove is pending', async () => {
    let resolveRemove!: () => void;
    removeMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          resolveRemove = () => resolve(undefined);
        }),
    );
    renderDialog();
    const removeButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Remove Grace Hopper',
    });

    fireEvent.click(removeButton);
    expect(removeButton.disabled).toBe(true);
    fireEvent.click(removeButton);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith(reviewer.id);

    await act(async () => {
      resolveRemove();
      await Promise.resolve();
    });
    expect(removeButton.disabled).toBe(false);
  });
});
