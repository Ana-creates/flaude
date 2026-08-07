/**
 * The ONE place the hosted Pro MCP server's hostname lives.
 *
 * Every https:// and wss:// URL that talks to the hosted relay is derived from
 * this constant. To build a lab variant of the plugin (pointing at
 * flaude-pro-mcp-lab.fly.dev), change ONLY this line — never the call sites.
 */
export const MCP_HOST = 'flaude-pro-mcp.fly.dev';
