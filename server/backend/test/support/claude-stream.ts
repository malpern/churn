/** An answer from Claude as Anthropic streams it. `gate` holds back the rest after the first `before` characters. */
export function claudeStream(answer: {
  model: string;
  text: string;
  stop_reason?: string;
  usage?: { input_tokens: number; output_tokens: number };
  before?: number;
  gate?: Promise<void>;
}): Response {
  const { model, text, stop_reason = "end_turn", usage = { input_tokens: 500, output_tokens: 1000 }, before = text.length, gate } = answer;
  const encoder = new TextEncoder();
  const event = (type: string, data: object) => encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const words = (part: string) => event("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
  return new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(event("message_start", { message: {
        id: "msg", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
      } }));
      controller.enqueue(event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
      controller.enqueue(words(text.slice(0, before)));
      await gate;
      if (before < text.length) controller.enqueue(words(text.slice(before)));
      controller.enqueue(event("content_block_stop", { index: 0 }));
      controller.enqueue(event("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }));
      controller.enqueue(event("message_stop", {}));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
