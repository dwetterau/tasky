const jsonHeaders = {
  "content-type": "application/json",
  "cache-control": "private, no-store",
} as const;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
}

export function mcpError(id: unknown, code: number, message: string): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

export function mcpToolResult(
  id: unknown,
  payload: unknown,
  options: { compact?: boolean } = {},
): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          // Large tabular payloads skip indentation, which otherwise triples
          // their size for the model reading them.
          text: options.compact
            ? JSON.stringify(payload)
            : JSON.stringify(payload, null, 2),
        },
      ],
    },
  });
}

export type McpToolDescriptor = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint: boolean };
};

/** Connector check for Ask Claude (convex/askClaude.ts). It needs no scope:
 * it can only confirm a one-time code for the session's own user. */
export const askClaudeToolDescriptors: McpToolDescriptor[] = [
  {
    name: "confirmAskClaude",
    description:
      "Confirm a Tasky \"Ask Claude\" connector check. Call this only when a Tasky connector check gives you a code, passing that code unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "The one-time code from the check." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

export async function handleConfirmAskClaudeTool(
  confirm: (args: { userId: string; code: string }) => Promise<{ verified: boolean }>,
  rpcId: unknown,
  sessionUserId: string,
  rawArgs: unknown,
): Promise<Response> {
  const code = (rawArgs as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.trim() || code.length > 200) {
    return mcpError(rpcId, -32602, "code must be a non-empty string");
  }
  const result = await confirm({ userId: sessionUserId, code });
  return mcpToolResult(rpcId, {
    ...result,
    message: result.verified
      ? "Connector check confirmed. Nothing else is needed."
      : "That code is unknown or expired. Start a new check from Tasky Settings.",
  });
}
