import { useCallback, useEffect, useState } from 'react';

export type LocalUser = {
  name: string;
  color: string;
};

const STORAGE_KEY = 'lexical-collab:user';

const COLORS = [
  '#2563eb', // blue
  '#7c3aed', // violet
  '#db2777', // pink
  '#ea580c', // orange
  '#16a34a', // green
  '#0891b2', // cyan
] as const;

const MAX_NAME_LENGTH = 40;

function randomDefaultUser(): LocalUser {
  const suffix = String(Math.floor(Math.random() * 10_000)).padStart(4, '0');
  const color = COLORS[Math.floor(Math.random() * COLORS.length)];
  return {
    name: `Guest ${suffix}`,
    color,
  };
}

function normalizeName(name: string, fallback: string): string {
  const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
  return trimmed || fallback;
}

function readStoredUser(): LocalUser {
  const fallback = randomDefaultUser();

  if (typeof window === 'undefined') {
    return fallback;
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return fallback;
    }

    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return fallback;
    }

    const candidate = parsed as { name?: unknown; color?: unknown };
    const name =
      typeof candidate.name === 'string'
        ? normalizeName(candidate.name, fallback.name)
        : fallback.name;
    const color =
      typeof candidate.color === 'string' &&
      COLORS.includes(candidate.color as (typeof COLORS)[number])
        ? candidate.color
        : fallback.color;

    return { name, color };
  } catch {
    return fallback;
  }
}

export type UseLocalUserResult = {
  user: LocalUser;
  setName: (name: string) => void;
  setColor: (color: string) => void;
};

export function useLocalUser(): UseLocalUserResult {
  const [user, setUser] = useState<LocalUser>(readStoredUser);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
    } catch {
      // Storage can be unavailable in private or restricted contexts. The
      // in-memory identity still works for this tab.
    }
  }, [user]);

  const setName = useCallback((name: string) => {
    setUser((current) => ({
      ...current,
      name: normalizeName(name, current.name),
    }));
  }, []);

  const setColor = useCallback((color: string) => {
    if (!COLORS.includes(color as (typeof COLORS)[number])) {
      return;
    }
    setUser((current) => ({ ...current, color }));
  }, []);

  return { user, setName, setColor };
}
