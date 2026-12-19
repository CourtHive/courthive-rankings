// Minimal Server-Sent Events parser for consuming the courthive-persons
// `/persons/events` stream.
//
// COPIED, DELIBERATELY, from competition-factory-server's
// `src/modules/account/persons/sse-parser.ts` — the consumer that has been in
// production against this exact producer since HiveID Phase 1. This service has
// no runtime dependency on CFS and there is no shared package between them, so
// the alternative to a copy is a second, differently-wrong parser written from
// the spec. A wire format read two ways by two consumers is architectural
// standard A5's failure mode; reading it the same way twice is the cheaper
// side of that trade.
//
// The wire format this handles is what NestJS `@Sse()` emits, and it is
// verified against `courthive-persons/src/modules/events/events.controller.ts`:
//
//   event: personMerged
//   data: {"eventId":"…","survivorId":"…","deprecatedId":"…","occurredAt":"…"}
//   <blank line>
//
// Only `event:`, `data:` and the blank-line terminator are handled. `id:`,
// `retry:` and comment lines are ignored — persons emits none of them, and if
// it starts to, the resume story here (`?since=<occurredAt>`) should be
// revisited rather than silently extended.

export interface SseEvent {
  event: string;
  data: any;
}

/**
 * Consume an SSE response body, calling `handler` for each complete message.
 * Returns when the stream closes or `signal` aborts. Does NOT reconnect —
 * that is the caller's loop, so backoff and the failure counter live in one
 * place rather than being split across two.
 */
export async function consumeSseStream(
  response: Response,
  handler: (event: SseEvent) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!response.body) throw new Error('SSE response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      // Events are separated by a blank line.
      let separatorIdx;
      while ((separatorIdx = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, separatorIdx);
        buffer = buffer.slice(separatorIdx + 2);
        const parsed = parseEventBlock(rawEvent);
        if (parsed) await handler(parsed);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Best-effort: the lock is already gone if the stream errored.
    }
  }
}

function parseEventBlock(block: string): SseEvent | null {
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const dataStr = dataLines.join('\n');
  try {
    return { event: eventName, data: JSON.parse(dataStr) };
  } catch {
    // Non-JSON data — not something courthive-persons emits.
    return null;
  }
}
