import { textOf, type ChatMessage } from "../../openai/types.ts";
import { toToolResultContent } from "../conversation.ts";
import { NO_RESULT_TEXT } from "../pendingTools.ts";

const PREAMBLE =
  "Earlier in this conversation (a transcript of the turns so far; carry on from the message that follows it):";

/** Tool output as plain text, with a marker where an image was. */
function resultText(message: ChatMessage & { role: "tool" }): string {
  return toToolResultContent(message.content)
    .map((c) => (c.type === "text" ? c.text : "[image]"))
    .join("\n");
}

/**
 * Turns an OpenAI-style history into a transcript that leads the first
 * prompt of a new session. The Copilot runtime has no way to load earlier
 * turns, so they are replayed as text. Reasoning is not included: it is the
 * client's summary, not the model's.
 *
 * Every tool call is paired with its result; a call the client never answered
 * gets a placeholder, and a result with no call is quoted as plain text.
 * Returns an empty string for an empty history.
 */
export function renderHistory(history: ChatMessage[]): string {
  const lines: string[] = [];
  const calls = new Map<string, string>();
  const answered = new Set<string>();
  const settle = (): void => {
    for (const [id, name] of calls) {
      if (!answered.has(id)) lines.push(`[tool result for ${name} (${id})]\n${NO_RESULT_TEXT}`);
    }
    calls.clear();
    answered.clear();
  };

  for (const m of history) {
    switch (m.role) {
      case "system":
      case "developer":
        settle();
        lines.push(`[system]\n${textOf(m.content)}`);
        break;
      case "user":
        settle();
        lines.push(`[user]\n${textOf(m.content)}`);
        break;
      case "tool": {
        const name = calls.get(m.tool_call_id);
        if (name === undefined) {
          lines.push(`[tool result ${m.tool_call_id}]\n${textOf(m.content)}`);
        } else {
          answered.add(m.tool_call_id);
          lines.push(`[tool result for ${name} (${m.tool_call_id})]\n${resultText(m)}`);
        }
        break;
      }
      case "assistant": {
        settle();
        const text = textOf(m.content);
        if (text.length > 0) lines.push(`[assistant]\n${text}`);
        for (const call of m.tool_calls ?? []) {
          calls.set(call.id, call.function.name);
          lines.push(
            `[assistant called ${call.function.name} (${call.id})]\n${call.function.arguments}`,
          );
        }
        break;
      }
    }
  }
  settle();
  return lines.length === 0 ? "" : `${PREAMBLE}\n\n${lines.join("\n\n")}`;
}
