// A thin seam over full-page navigation, isolated in its own module so
// tests can observe where login() sends the browser (via vi.mock) instead
// of triggering jsdom's "not implemented: navigation" error.
export function redirectTo(url: string): void {
  window.location.assign(url);
}
