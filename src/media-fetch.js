'use strict';

// Bound startup and pending upstream reads, never playback or downstream pauses.
module.exports = async function mediaFetch(url, {
  signal, firstByteTimeoutMs = 30000, idleTimeoutMs = 30000, ...options
} = {}) {
  const timeout = new AbortController();
  const upstream = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  function deadline(ms, phase) {
    return setTimeout(() => timeout.abort(new DOMException(`Media ${phase} timeout`, 'TimeoutError')), ms);
  }

  let response, reader, first;
  const startup = deadline(firstByteTimeoutMs, 'first byte');
  try {
    response = await fetch(url, {...options, signal:upstream});
    if (!response.body) return response;
    reader = response.body.getReader();
    first = await reader.read();
  } finally {
    clearTimeout(startup);
  }

  const body = new ReadableStream({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(first.value);
      first = null;
    },
    async pull(controller) {
      const timer = deadline(idleTimeoutMs, 'idle');
      try {
        const {done, value} = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  }, {highWaterMark:0});
  return new Response(body, response);
};
