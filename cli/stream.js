// A space's live video, decoded: screen-relay's H.264 stream through ffmpeg
// into raw RGB frames. openStream calls onFrame(rgb, width, height) for each
// decoded frame. With control: true it opens /stream?take=1, which also owns
// the desktop's input: input records sent on it keep buttons and keys held
// between messages, so drags work (POST /input releases them per request).
// Without, /stream?view=1 only watches.
import { spawn } from "node:child_process";

const AUD = Buffer.from([0, 0, 0, 1, 0x09, 0xf0]); // ends an access unit so ffmpeg emits it at once

function header(type, gen, seq, len = 0) {
  const h = Buffer.alloc(20);
  h.write("NSL1", 0, "ascii"); h.writeUInt8(1, 4); h.writeUInt8(type, 5); h.writeUInt32BE(gen, 8); h.writeUInt32BE(seq, 12); h.writeUInt32BE(len, 16);
  return h;
}

/**
 * @param {{url: string, token: string}} space
 * @param {{ maxWidth?: number, upscale?: boolean, onFrame: (rgb: Buffer, w: number, h: number) => void, onClose?: (err?: Error) => void }} opts
 */
export function openStream(space, { maxWidth = 1600, upscale = false, control = false, onFrame, onClose }) {
  const ws = new WebSocket(`${space.url.replace(/^http/, "ws")}/stream?${control ? "take=1" : "view=1"}`, { protocols: ["nsl1"], headers: { authorization: `Bearer ${space.token}` } });
  ws.binaryType = "arraybuffer";
  let ff = null, outW = 0, outH = 0, pending = Buffer.alloc(0), closed = false, gen = 1;

  const close = (err) => {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch {}
    try { ff?.stdin.end(); ff?.kill(); } catch {}
    onClose?.(err);
  };

  // ffmpeg starts at the first frame, once the desktop size is known, so the
  // output size (and so each raw frame's byte length) is exact.
  const startDecoder = (w, h) => {
    outW = (upscale ? maxWidth : Math.min(w, maxWidth)) & ~1; // upscale: exactly maxWidth wide
    outH = Math.round((h * outW) / w) & ~1;
    ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "fatal", "-max_error_rate", "1", "-err_detect", "ignore_err",
      "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "0", "-f", "h264", "-i", "pipe:0",
      "-fps_mode", "passthrough", "-threads", "1",
      ...(outW !== w ? ["-vf", `scale=${outW}:${outH}:flags=bicubic`] : []),
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
    ff.on("error", (e) => close(new Error(`ffmpeg: ${e.message} (install ffmpeg)`)));
    ff.on("exit", () => close());
    const size = outW * outH * 3;
    ff.stdout.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let latest = null;
      while (pending.length >= size) { latest = pending.subarray(0, size); pending = pending.subarray(size); }
      if (latest) onFrame(Buffer.from(latest), outW, outH); // only the newest when several queue up
    });
  };

  ws.onmessage = (ev) => {
    const m = Buffer.from(ev.data);
    if (m.length < 20 || m.toString("ascii", 0, 4) !== "NSL1" || m.readUInt8(5) !== 1) return;
    const seq = m.readUInt32BE(12), len = m.readUInt32BE(16);
    gen = m.readUInt32BE(8);
    const p = m.subarray(20, 20 + len);
    if (!ff) startDecoder(p.readUInt16BE(0), p.readUInt16BE(2));
    ff.stdin.write(p.subarray(12));
    ff.stdin.write(AUD);
    ws.send(header(2, gen, seq)); // ACK in order so the server keeps sending
  };
  ws.onerror = () => close(new Error("could not open the video stream"));
  ws.onclose = () => close();
  /** Send 16-byte input records on this connection (control streams only). */
  const sendInput = (records) => {
    if (!control || ws.readyState !== 1) return false;
    for (const r of records) ws.send(Buffer.concat([header(3, gen, 0, 16), r]));
    return true;
  };
  return { close, sendInput };
}
