/**
 * The JSON-RPC message of one `POST /mcp` (spec MCP-22). The protocol sends
 * each message as its own request, so the body is one JSON value and never an
 * array. It is parsed here, once, and every later step works from that value.
 */
import { ProtocolErrorCode } from '@modelcontextprotocol/server';

export type ParsedMessage =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly code: number; readonly message: string };

export function parseMessage(text: string): ParsedMessage {
  if (text === '') {
    // No body at all: the SDK owns that answer, as it does for GET and DELETE.
    return { ok: true, body: undefined };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, code: ProtocolErrorCode.ParseError, message: 'Parse error: Invalid JSON' };
  }
  return Array.isArray(body)
    ? {
        ok: false,
        code: ProtocolErrorCode.InvalidRequest,
        message: 'Invalid Request: send one JSON-RPC message per request',
      }
    : { ok: true, body };
}
