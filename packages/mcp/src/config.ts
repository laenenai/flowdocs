/**
 * Fail fast when the MCP server has no access token. The server forwards this
 * token to the FlowDoc API; there is no tokenless or dev fallback.
 */
export function assertMcpToken(env: NodeJS.ProcessEnv): string {
  const token = env.COLLAB_API_TOKEN?.trim() ?? '';
  if (token === '') {
    throw new Error('COLLAB_API_TOKEN is required; mint one with mise run token');
  }
  return token;
}
