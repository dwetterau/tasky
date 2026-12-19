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
  {
    name: "answerAskClaude",
    description:
      "Send the answer to a Tasky \"Ask Claude\" request back to the user. Call it once with the final answer, using the askId from the request. Write plain text without Markdown, at most 8,000 characters.",
    inputSchema: {
      type: "object",
      properties: {
        askId: { type: "string", description: "The Ask ID from the request." },
        answer: { type: "string", description: "The answer, as plain text." },
      },
      required: ["askId", "answer"],
      additionalProperties: false,
    },
  },
];

export async function handleAnswerAskClaudeTool(
  save: (args: { userId: string; askId: string; answer: string }) => Promise<{ saved: boolean }>,
  rpcId: unknown,
  sessionUserId: string,
  rawArgs: unknown,
): Promise<Response> {
  const { askId, answer } = (rawArgs ?? {}) as { askId?: unknown; answer?: unknown };
  if (typeof askId !== "string" || !askId.trim() || askId.length > 100) {
    return mcpError(rpcId, -32602, "askId must be a non-empty string");
  }
  if (typeof answer !== "string" || !answer.trim()) {
    return mcpError(rpcId, -32602, "answer must be a non-empty string");
  }
  if (answer.length > 8000) {
    return mcpError(rpcId, -32602, "answer is limited to 8,000 characters; shorten it");
  }
  const result = await save({ userId: sessionUserId, askId, answer });
  return mcpToolResult(rpcId, {
    ...result,
    message: result.saved
      ? "Answer delivered to Tasky."
      : "No Ask Claude request with that ID belongs to this account.",
  });
}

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
