// The SSE parser, at the chunk boundary.
//
// `openStream`'s specs cover the happy path end to end. What they cannot reach
// is the case this file exists for: a network read that ends in the MIDDLE of
// an event. The parser buffers across reads, and a copy of it that dropped the
// partial tail would still pass every whole-block test while losing a merge
// roughly whenever one straddled a TCP segment — which is to say rarely, and
// unreproducibly.

import { consumeSseStream } from './sse-parser';

/** A response whose body arrives as exactly these chunks, in order. */
function streamOf(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function collect(chunks: string[]) {
  const seen: { event: string; data: any }[] = [];
  await consumeSseStream(streamOf(chunks), (event) => {
    seen.push(event);
  });
  return seen;
}

describe('consumeSseStream', () => {
  it('reassembles an event split across reads', async () => {
    const seen = await collect(['event: personMerged\ndata: {"survi', 'vorId":"s1","deprecatedId":"d1"}\n\n']);

    expect(seen).toEqual([{ event: 'personMerged', data: { survivorId: 's1', deprecatedId: 'd1' } }]);
  });

  it('emits every event in a chunk that carries several', async () => {
    const seen = await collect([
      'event: heartbeat\ndata: {"at":"t0"}\n\nevent: personMerged\ndata: {"survivorId":"s1","deprecatedId":"d1"}\n\n',
    ]);

    expect(seen.map((e) => e.event)).toEqual(['heartbeat', 'personMerged']);
  });

  it('drops a trailing partial event rather than emitting half of one', async () => {
    // A stream cut mid-event: persons restarting, or a proxy timing out. The
    // reconnect asks again with `?since=`, so the right move is to lose the
    // fragment, not to hand a caller an event with missing fields.
    const seen = await collect(['event: personMerged\ndata: {"survivorId":"s1"']);

    expect(seen).toEqual([]);
  });

  it('tolerates CRLF line endings and comment lines', async () => {
    const seen = await collect([': keep-alive\r\nevent: personMerged\r\ndata: {"survivorId":"s1"}\r\n\n']);

    expect(seen).toEqual([{ event: 'personMerged', data: { survivorId: 's1' } }]);
  });

  it('skips a block whose data is not JSON instead of throwing into the stream loop', async () => {
    // Throwing here would kill the connection and be counted as a stream
    // failure, so one malformed frame would cost the whole subscription.
    const seen = await collect(['event: personMerged\ndata: not-json\n\nevent: personMerged\ndata: {"survivorId":"s2"}\n\n']);

    expect(seen).toEqual([{ event: 'personMerged', data: { survivorId: 's2' } }]);
  });

  it('refuses a response with no body rather than silently consuming nothing', async () => {
    await expect(consumeSseStream({ body: null } as any, () => undefined)).rejects.toThrow(/no body/);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    const seen: unknown[] = [];

    await consumeSseStream(
      streamOf(['event: personMerged\ndata: {"survivorId":"s1"}\n\n']),
      (event) => {
        seen.push(event);
      },
      controller.signal,
    );

    expect(seen).toEqual([]);
  });
});
