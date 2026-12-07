// sse.js -- a small, bounded Server-Sent Events parser and writer.

const MAX_PENDING = 8 * 1024 * 1024;

// Feed it text chunks; it calls onEvent({event, data}) per complete block and
// onActivity() for any bytes at all (a keep-alive comment counts as life).
export function createSseParser(onEvent, onActivity = () => {}) {
  let pending = "";
  return {
    push(chunk) {
      onActivity();
      pending += chunk;
      // Normalise CRLF/CR; a trailing CR may be half a CRLF, so it waits.
      const held = pending.endsWith("\r") ? "\r" : "";
      pending = pending.slice(0, pending.length - held.length).replace(/\r\n?/g, "\n") + held;
      if (pending.length > MAX_PENDING) {
        pending = "";
        throw new Error("SSE block too large");
      }
      let index;
      while ((index = pending.indexOf("\n\n")) >= 0) {
        const block = pending.slice(0, index);
        pending = pending.slice(index + 2);
        let event = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).replace(/^ /, "");
        }
        if (data) onEvent({ event, data });
      }
    }
  };
}

export function sseFrame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}
