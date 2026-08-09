import type { License } from '../../shared/types';
import { MCP_HOST } from '../mcp/host';

/**
 * The strings a Pro user pastes into Claude, derived in ONE place.
 *
 * These used to be built inside SettingsView. Now that the home screen also
 * offers "Copy connection URL", two copies of this logic would be two chances
 * to drift — and the thing that drifts is the auth mode, which is exactly the
 * thing that silently breaks a connection.
 *
 * Prefer the Bearer token (a real secret). The ?email= form is the legacy
 * fallback for licences activated before token auth existed, and it dies when
 * the server's migration window closes.
 */
export function hostedSseUrl(license: License | null): string {
  if (license?.mcpToken) {
    // PATH, not query string. Claude Desktop's "add custom connector" flow
    // probes the endpoint without the query string, so `?token=...` was
    // answered by the bare `/sse` — a 401 — which Desktop reads as "this
    // server uses OAuth". It then fails with "Couldn't register with the
    // sign-in service" without ever trying the credential the user pasted.
    // In the path there is nothing to drop and no 401 to misread.
    return `https://${MCP_HOST}/t/${encodeURIComponent(license.mcpToken)}/sse`;
  }
  if (license?.email) {
    return `https://${MCP_HOST}/sse?email=${encodeURIComponent(license.email)}`;
  }
  return `https://${MCP_HOST}/sse?email=<your-email>`;
}

export function cliCommandFor(license: License | null): string {
  if (license?.mcpToken) {
    return `claude mcp add flaude --transport sse https://${MCP_HOST}/sse --header "Authorization: Bearer ${license.mcpToken}"`;
  }
  return `claude mcp add flaude --transport sse ${hostedSseUrl(license)}`;
}

/**
 * Copy text, in a sandboxed iframe.
 *
 * navigator.clipboard is frequently blocked by Figma's iframe permissions, and
 * when it is, the promise rejects rather than falling back — so a plain
 * writeText() call looks like a dead button. The textarea + execCommand path
 * is deprecated everywhere and still the only thing that reliably works here.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked. Fall through.
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}
