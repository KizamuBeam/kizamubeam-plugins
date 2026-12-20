// Template for a driver plugin in TypeScript (#616): a made-up controller with a text protocol over serial or TCP.
// Replace the commands with your controller's. The app keeps the port, the stop (driver.stopSequence in
// plugin.json), the work-area check and the laser lock; this code only turns commands and jobs into bytes and
// reads the replies. Contract: docs/driver-plugins.md in the main repository.
//
//   HELLO        → OK <name>             handshake on connect
//   ?            → IDLE|RUN|HOLD <x> <y> status, position in mm
//   J <dx> <dy> <feed>                    jog (relative, mm, mm/min)
//   M <x> <y> <feed>                      move (absolute)
//   H / P / R                             home, pause, resume
//   L <x> <y> <power 0-1000> <feed>       one job line; the job ends with END
//   STOP                                  stop (in plugin.json, sent by the app itself)
import { defineDriver, fromHex, hex, type DriverDevice } from '../../../sdk/ts';

/** Settings of the open connection, from connect (the driver.settings values the user chose) */
let flipY = false;
let bedH = 300;

const text = (s: string) => hex(Array.from(s, (c) => c.charCodeAt(0)));
const line = (s: string) => ({ send: text(s + '\n') });
const read = (rx: string) => String.fromCharCode(...fromHex(rx)).trim();
const num = (v: number) => (Math.round(v * 1000) / 1000).toString();
const y = (v: number) => (flipY ? bedH - v : v);

function connect(device: DriverDevice) {
  flipY = device.settings.flipY === true;
  bedH = device.bedH;
}

defineDriver({
  encodeCommand(c) {
    switch (c.cmd) {
      case 'connect':
        connect(c.device);
        return { send: text('HELLO\n'), replyBytes: 64, replyMs: 500 };
      case 'status':
        return { send: text('?\n'), replyBytes: 64, replyMs: 300 };
      case 'jog':
        return line(`J ${num(c.dx)} ${num(flipY ? -c.dy : c.dy)} ${Math.round(c.feed)}`);
      case 'move':
        return line(`M ${num(c.x)} ${num(y(c.y))} ${Math.round(c.feed)}`);
      case 'home':
        return line('H');
      case 'pause':
        return line('P');
      case 'resume':
        return line('R');
    }
    return null;
  },

  decode(r) {
    const s = read(r.rx);
    if (r.cmd === 'connect') return s.startsWith('OK') ? { ok: true, message: s.slice(2).trim() || 'connected' } : { ok: false, message: 'No answer to HELLO' };
    if (r.cmd !== 'status') return null;
    // A missing or garbled reply is not an error: report nothing and let the next poll try again
    const m = /^(IDLE|RUN|HOLD)\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(s);
    if (!m) return null;
    const state = m[1] === 'RUN' ? 'Run' : m[1] === 'HOLD' ? 'Hold' : 'Idle';
    return { state, pos: [Number(m[2]), y(Number(m[3]))] };
  },

  encodeJob(job) {
    connect(job.device);
    const m = job.moves;
    const out: string[] = [];
    for (let i = 0; i < m.x.length; i++) out.push(`L ${num(m.x[i])} ${num(y(m.y[i]))} ${Math.round(m.s[i] * 1000)} ${Math.round(m.f[i])}`);
    out.push('END', '');
    return { data: text(out.join('\n')) };
  },
});
