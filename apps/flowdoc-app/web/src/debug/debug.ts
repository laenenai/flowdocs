const DEBUG_STORAGE_KEY = 'flowdoc:debug';

export function resolveDebug(
  search: string = window.location.search,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> =
    window.localStorage,
): boolean {
  const params = new URLSearchParams(search);
  if (params.get('debug') === '1') {
    storage.setItem(DEBUG_STORAGE_KEY, '1');
    return true;
  }
  if (params.get('debug') === '0') {
    storage.removeItem(DEBUG_STORAGE_KEY);
    return false;
  }
  return storage.getItem(DEBUG_STORAGE_KEY) === '1';
}
