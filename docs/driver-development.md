# Driver plugin guide

This guide shows how to write, test and publish a **driver plugin**: a plugin that lets [KizamuBeam](https://github.com/KizamuBeam/kizamubeam) control a laser controller it doesn't support yet. It is a companion to the general [plugin developer guide](plugin-development.md), which covers the repository, packs, manifests and publishing for all plugin types; read its sections 1, 2 and 4 first.

The exact contract (every field, limit and call) is in the main repository: [docs/driver-plugins.md](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/driver-plugins.md). This guide explains the workflow and links there instead of repeating it. Users read about drivers in the manual under Features and tools → Driver plugins.

**Contents**

1. [What a driver does, and what it doesn't](#1-what-a-driver-does-and-what-it-doesnt)
2. [Before you start: knowing the protocol](#2-before-you-start-knowing-the-protocol)
3. [Start from a template](#3-start-from-a-template)
4. [The `driver` section of the manifest](#4-the-driver-section-of-the-manifest)
5. [Live commands: `encodeCommand` and `decode`](#5-live-commands-encodecommand-and-decode)
6. [Jobs: `encodeJob`](#6-jobs-encodejob)
7. [Testing](#7-testing)
8. [Publishing](#8-publishing)
9. [Troubleshooting](#9-troubleshooting)
10. [Examples](#10-examples)

---

## 1. What a driver does, and what it doesn't

A driver is a **translator**. KizamuBeam asks it three things:

| Call | Question | Answer |
| --- | --- | --- |
| `encodeCommand(cmd)` | "Which bytes connect, read the status, jog, move, home, pause or resume?" | Bytes to send, and how many reply bytes to wait for |
| `decode(reply)` | "What does this reply mean?" | State, position, a message, or whether the handshake worked |
| `encodeJob(job)` | "Which bytes run this whole job?" | One block of bytes, or a list of packets |

Everything else stays in the app, and you can't change it from a driver:

- **The port.** The app opens the serial port, TCP connection or UDP socket, writes your bytes, reads the replies and handles chunking, acknowledgements and retries as the manifest says. A driver never touches a port, a file or the network.
- **Stop.** The stop is a fixed byte sequence in your manifest (`stopSequence`), or one your `connect` answer gives for the session. The app sends it itself, without calling your code, so Stop works even when your driver hangs.
- **Safety checks.** Every job point and every move target is checked against the work area before your code sees it. A driver from a file starts with the laser locked until the user unlocks it per device; only drivers from the signed catalogue may fire right away.
- **Test fire** and G-code features (macros, custom G-code, console lines) don't exist for drivers.

Your code runs in a sandbox inside the app's machine connection (wasmi, with QuickJS for JavaScript): no `require`, modules, `fetch`, timers or files, and a fuel limit per call. It may keep state between calls, for example the device settings from `connect`.

## 2. Before you start: knowing the protocol

A driver is only as good as your knowledge of the controller's protocol. You need to know, for each operation, which bytes the controller expects and what it answers:

- the **handshake** (if any) and how to recognise the controller;
- **status** and **position**: which request, and how to read state and coordinates from the reply;
- **jog**, **absolute move**, **home**, **pause/resume**;
- **stop**: one fixed sequence the controller always obeys (required);
- the **job format**: how a job is framed, how moves, power and speed are encoded, and how the controller acknowledges data;
- the coordinate system: units, where the origin is, which way Y points.

Good sources are the manufacturer's documentation, open-source software that already speaks the protocol (check its licence), and your own recordings of the traffic between the manufacturer's software and your controller (a serial port monitor for USB, Wireshark for network controllers).

**Rules for the code you publish here:**

- The repository is GPL-3.0-or-later. Only use code and documentation whose licence allows that, and credit it in your README.
- Don't commit decompiled or disassembled code from the manufacturer's software, or its binaries. Describe the protocol in your own words and code.
- Be honest in the README about what you tested on real hardware and what you didn't.

## 3. Start from a template

Two templates implement the same made-up text protocol (`HELLO`, `?`, `J`, `M`, `H`, `P`, `R`, job lines `L x y power feed`, `END`, stop `STOP`), with one device setting (`flipY`):

| Template | Language | Helpers |
| --- | --- | --- |
| `templates/driver-typescript` | TypeScript, bundled with esbuild | `defineDriver`, `hex`, `fromHex` and the types `DriverDevice`, `DriverJob` … from `sdk/ts` |
| `templates/driver-rust` | Rust, compiled to `wasm32-unknown-unknown` | the `Driver` trait, `hex`, `from_hex` from `kzb_plugin::driver`, and `export_driver!` |

Copy one into `plugins/<slug>/`, then:

1. Give the pack and the plugin your own id (`com.yourname.mycontroller-driver`), name, description and author in `plugin.json`.
2. Keep the SDK paths: `templates/` and `plugins/` are at the same depth, so `../../../sdk/ts` (TypeScript) and `path = "../../sdk/rust"` (Rust `Cargo.toml`) still work.
3. Build it: `npm run pack -- plugins/<slug>`. That writes `dist/` and the `.kzp`.
4. Replace the made-up protocol with your controller's, one command at a time, testing as you go (section 7).

TypeScript is the quicker start. Rust is much faster for large jobs; both run in the same sandbox.

## 4. The `driver` section of the manifest

A driver plugin has `"type": "driver"`, `"params": []` and a `driver` section instead of parameters. The fields you will set:

| Field | What to put there |
| --- | --- |
| `transport.kinds` | The transports your controller offers: `serial`, `tcp`, `udp`, `usb` (at least one). Over the network the app uses TCP when you list it, otherwise UDP. `usb` is for controllers without a serial port, such as galvo boards; see `transport.usb`. |
| `transport.baud`, `transport.port` | The usual baud rate and network port. The device dialog fills them in when the user picks your driver. |
| `transport.localPort` | Only for UDP controllers that answer a fixed port instead of the sender. |
| `transport.usb` | Required with `usb`: `ids` (the devices you support, `{ "vid": "9588", "pid": "9899" }`, 4 hex digits each), `interface` (default 0), the bulk endpoints `out` (e.g. `"02"`) and `in` (e.g. `"88"`), and `readBytes` (size of one read, default 512). The app lists and opens only these devices. Each `send` is one bulk transfer. USB works only in the desktop app. On Windows the user needs the WinUSB driver (Zadig), on Linux a udev rule; the app's manual explains both. Set `minApp` to the first release that includes USB (KizamuBeam PR #661). |
| `transport.usb` (optional fields) | `endpoints`: up to 8 further bulk endpoints (`"02"`, `"84"`), which steps and program operations name with `ep` / `replyEp`. `init`: up to 8 vendor control requests sent after opening, `{ "request": "b1", "value": 258, "index": 0, "data": "hex" }` (a CH341 switched to EPP mode for the K40 and Moshiboard). `clearHalt: true` clears stalled endpoints on opening. `announce: { "out": "01", "in": "81", "bytes": 2, "ok": "01", "retries": 10 }`: before every write its length goes to an interrupt endpoint and the app waits for the go-ahead byte (Newly boards). Set `minApp` to the first release that includes KizamuBeam PR #669. |
| `framing` | How a job is written: `chunkBytes`, and `ack`/`nak` bytes when the controller confirms each chunk, with `ackTimeoutMs` and `retries`. |
| `pollMs` | How often the app asks for the status while connected and during a job. |
| `stopSequence` | The bytes that stop the controller, in hex. **Required.** If the stop depends on the connection (scrambling, checksums), also answer `session.stop` from `connect`. |
| `capabilities` | What the driver supports: `status`, `jog`, `move`, `home`, `pause`, `job`, `frame`. The app only offers what you list. List `status`: without it the app can't tell when a job ends. `frame`: the controller traces the frame itself (section 5). |
| `startGraceMs` | How long a controller may take to start after the upload before an Idle status counts as "done" (default 1500). |
| `experimental` | `true` while the driver hasn't run on real hardware: the laser stays locked until the per-device unlock even when the driver comes from the signed catalogue. |
| `file` | `ext` and `label` for saving a job as the controller's file. Leave it out if the controller has no file format. |
| `discover` | Optional: a short query for **Find lasers on the network**, so the app finds your controller, even before the user installed your driver. `{ "transport": "udp", "send": "hex", "expect": ["hex prefix"], "waitMs": 400 }`, or `expectText` for texts the reply contains; `port` and `localPort` default to `transport`. It must only ask: no settings, no motion, no laser. Set `minApp` to the first release that includes KizamuBeam PR #675. See section 7. |
| `settings` | Up to 20 device settings, written like plugin parameters (`number`, `int`, `length`, `enum`, `bool`), with labels in `texts`. Use them for things that differ between machines, such as the origin corner. |

Labels and the driver's name go into `texts` (English at least, German and Italian welcome). Unknown fields are refused, so `plugin:check` catches typos. Full schema: [Manifest: `driver` section](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/driver-plugins.md#manifest-driver-section).

Set `minApp` to the first KizamuBeam release with driver plugins (the release after 2.9.30), so older apps don't offer your pack.

## 5. Live commands: `encodeCommand` and `decode`

`encodeCommand` gets `{ cmd, … }` and returns `{ send, replyBytes?, replyMs? }` with the bytes as a lower-case hex string, or `null` for a command you don't support:

- **`connect`** comes once per connection with `device`: name, work area (`bedW`, `bedH`), baud rate, the laser module, the transport in use and the values of your `settings`. Keep what you need in a variable. Answer the handshake bytes, or `null` if there is none. `decode` of the reply may return `ok: false` with a `message` to refuse the connection (wrong controller, no answer).
- **`status`** must read state and position. When the controller needs several requests (status, X, Y), answer `{ steps: [ … ] }` with up to 16 exchanges; `decode` then gets every reply in `rxs`.
- **`jog`** (`dx`, `dy` relative, `feed`), **`move`** (`x`, `y` absolute, `feed`), **`home`**, **`pause`**, **`resume`**.
- **`frame`** (capability `frame`): `path`, the frame's corners `[[x, y], …]`, checked against the work area, plus `feed` and `device`. For controllers that trace a frame themselves (a galvo's red pointer, a preview light). Answer like a command or with a `program` (section 6); `null` lets the app move to each corner instead (needs `move`).
- **`jobEnd`** comes after every job and driver frame, also after a stop (`ok` false): switch off what the job switched on. `null` when there is nothing to do.
- `connect` and `jobEnd` may have up to 8192 `steps`, for boards that take a whole table at start-up.

Coordinates are in mm with the origin at the **front left** of the work area. If your controller counts from another corner or in other units, convert in the driver (the templates' `flipY` shows how).

`decode({ cmd, rx, rxs })` returns any of `{ state, pos, message, ok }`, or `null`. `state` is `Idle`, `Run`, `Hold`, `Alarm` or `Home`. A missing or garbled status reply is normal on a busy line: return `null` and let the next poll try again rather than throwing. Three failed polls in a row during a job make the app stop the job.

## 6. Jobs: `encodeJob`

`encodeJob` gets the whole job, already checked against the work area:

- `moves`: parallel arrays `x`, `y` (mm), `s` (power 0 … 1), `f` (feed in mm/min, 0 = rapid), `layer`, `z` (focus offset), `dwell` and `dwellS`. Passes, overscan, rotary and cut order are already applied; one entry is one straight move.
- `layers`: the settings of the layers used (speed, power, minimum power, passes, air assist, colour), for controllers that store them per layer.
- `bed`, `start`, `startFrom`, `returnHome` and `device` (as in `connect`; `device.transport` is `file` when the user saves the job).

Return `{ data: "hex" }` (written in chunks of `framing.chunkBytes`) or `{ packets: [ "hex", … ] }` (each written whole, for example one UDP datagram with its own checksum). After writing, the app polls the status until the controller is idle again.

Controllers that take a job through a conversation answer `{ program: [ … ] }` instead, a list of operations the app runs in order without calling your code again:

| Operation | Does |
| --- | --- |
| `{ send: "hex" }` | write |
| `{ read: 8, ms: 500 }` | read a reply and drop it |
| `{ expect: "050101", ms: 2000, reject: ["050100"], error: "…" }` | wait for these bytes; fail on a rejected answer or after `ms` |
| `{ poll: { send, replyBytes, replyMs }, at: 6, mask: 32, value: 32, everyMs: 5, ms: 60000 }` | ask until a bit of the reply is set (`not: true`: until it differs) |
| `{ poll: { … }, state: "Idle", live: true, ms: 86400000 }` | ask until your `decode` (as a status reply) reports the state; `live`: shown in the app, pause works, up to 24 h, for one part of a job before the next |
| `{ poll: { … }, at: 1, value: 205, fail: [237, 239], ms: 10000 }` | ask until the code comes; a `fail` code ends the job at once |
| `{ packet: "hex", poll: { send: "a0", replyBytes: 6 }, at: 1, ready: [206], resend: [207], fail: [239], retries: 3, ms: 600000 }` | a packet the controller confirms through its status: wait for a `ready` code, write, wait again; a `resend` code (bad checksum) writes it again, up to `retries` times (the K40) |
| `{ delayMs: 100 }` | pace the writes |

On USB, `send`, `read`, `expect` and the `poll` request take `ep` / `replyEp` for the endpoints in `transport.usb.endpoints`; steps (connect, status, live commands) take `ep`, `replyEp` and `delayMs` (up to 2 s after the step) too. Jog, move, home, pause, resume, frame and `jobEnd` may also answer with a program. A controller that reports no status (Newly) returns `estimatedMs` with the job: the app takes the job as done after that time.

Stop works between any two operations and inside every wait; a failed `expect` or `poll` stops the job and shows your `error` text. When `device.transport` is `file`, return `data`. The two examples below use programs: the LaserPecker 2 announces a file and waits for "ready" and "stored", the galvo board gets each packet once it reports it is ready.

Tips:

- The numbers are not rounded. Round to the controller's resolution yourself, and do it the same way everywhere.
- Large jobs have tens of thousands of moves. Avoid string concatenation in inner loops and per-byte `toString(16)`; build byte arrays and convert them to hex once (the Ruida driver uses lookup tables). The fuel limit grows with the input size, but a slow driver can still run out.
- `startFrom: "user"` currently gets no move to the user origin from the app; treat it like `current`.

## 7. Testing

Test in this order. Each step finds different mistakes, and none of them needs the laser to fire.

### 1. Build and the repository check

```bash
npm run pack -- plugins/<slug>
npm test                      # builds and checks every plugin, as CI does
```

### 2. Unit tests of your encoder

Write `node --test` tests for the bytes you know: a status request, a jog, a short job. Compare against bytes you recorded from the manufacturer's software. This is the cheapest place to catch scrambling, checksum and rounding mistakes. The Ruida reference driver is tested byte for byte against the app's built-in Ruida output (`scripts/plugin-driver-test.ts` in the main repository).

### 3. `plugin:check` in the main repository

```bash
cd ../kizamubeam
npm run plugin:check ../kizamubeam-plugins/plugins/<slug>
```

It runs your driver in the app's engines once per declared transport: `connect` (and its `session`), every capability, `decode` of a status without any reply (must not crash), and a two-point job for every transport and as a file. It warns when `status` or `file` is missing.

### 4. Against a simulated controller

If your controller has a simulator, use it. The [KizamuBeam Virtual Machine](https://github.com/KizamuBeam/kizamubeam-vm) emulates GRBL, FluidNC and Ruida; the main repository shows how the Ruida driver is run against it (see "Tests" in docs/driver-plugins.md). For your own protocol, a small script that answers like the controller over a TCP port or a virtual serial pair is often enough.

### 5. In the app, laser off

Install your `.kzp` from file (**File → Extensions … → Install …**). Because it isn't from the signed catalogue, the laser stays locked. Create a device with the firmware **Driver plugin** and your driver, then:

1. connect, and check that the status and the head position match the machine;
2. jog in all four directions, move to a few positions, home;
3. frame a small design in every corner of the work area;
4. save a job as a file (if you declared `file`) and open it in the manufacturer's software;
5. press **Stop** while the head moves and check that the controller stops.

### 6. With the laser

Only now unlock the laser for your device and run a small job at low power, with eye protection, the lid closed, the exhaust on and your hand near the emergency stop. Then try engraving and cutting, several layers and a long job.

Write in your pull request which of these steps you did and on which controller and firmware.

### Network discovery

If your driver has `driver.discover`, check it like the rest: the query must be one your controller answers in any
state, without side effects (a status or ID read, never a setting or a move). In the app, run **Laser → Device →
Devices … → Find lasers on the network …** with the controller switched on and once with it off: it should appear
once, and nothing else on the network should match. The catalogue copies the query into its entry (`drivers`), so
the search can offer your driver to users who haven't installed it. The reference Ruida driver in the main repository
has an example.

## 8. Publishing

Publishing works as for every plugin (see [Publishing](plugin-development.md#13-publishing-from-pull-request-to-catalogue)), with more care, because **a driver from the signed catalogue may fire the laser without the per-device unlock**:

- One driver per pull request, with a README that names the controllers and firmware versions it was tested with, what works, what doesn't, and where the protocol knowledge comes from.
- Say which steps of section 7 you did. Expect the maintainers to ask for unit tests with recorded bytes and for a report from a real machine before a driver goes into the catalogue.
- Or publish it with `"experimental": true` in the `driver` section: it can go into the catalogue for testers, and the laser stays locked until each user unlocks it for their device. Remove the flag once real machines have confirmed it.
- Until then, share the `.kzp` directly (for example in a GitHub release of your fork, or on Discord). Users install it from file, and it runs laser-off until they unlock it for their device.

## 9. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| The pack is refused on install | A manifest rule, often an unknown field in `driver`, a missing `stopSequence`, params on a driver, or hex with an odd number of digits. `plugin:check` names it. |
| `plugin-imports` (Rust) | A dependency added WebAssembly imports. Drivers must import nothing; remove `wasm-bindgen`-style crates. |
| `plugin-timeout` on a job | Too slow for the fuel limit. Build bytes in arrays and convert to hex once; avoid regular expressions and string building in loops. |
| The connection is refused | `decode` of `connect` returned `ok: false` or threw, or `replyBytes`/`replyMs` are too small for the controller's answer. |
| The head position doesn't move in the app | `decode` of `status` returns no `pos`, or your coordinates are in the wrong unit or corner. |
| The job never ends in the app | `status` never reports `Idle` after the job, or `status` isn't in `capabilities`. |
| "No acknowledgement" during a job | `framing.ack` doesn't match what the controller sends, or `ackTimeoutMs` is too short for large chunks. |
| Stop does nothing | `stopSequence` is wrong, or the stop is scrambled per connection: answer `session.stop` from `connect`. |

## 10. Examples

| Example | Shows |
| --- | --- |
| `templates/driver-typescript`, `templates/driver-rust` | A small text protocol: handshake, status, jog, move, a job, a device setting |
| [`plugins/ruida-driver`](https://github.com/KizamuBeam/kizamubeam/tree/main/plugins/ruida-driver) in the main repository | A real controller over USB and UDP: scrambling with a magic byte, multi-step status reads, a `session` with stop and acknowledgement bytes, packets with checksums, device settings, fast byte building |
| `plugins/laserpecker-lp2-driver` | Framed serial protocol with checksums, a job `program` with handshakes and paced chunks, one file per layer with `live` polls between them, a preview light as `frame`, a device preset in the pack, byte tests against another program's output |
| `plugins/bjjcz-galvo-driver` | USB bulk transport, 4000+ start-up commands, readiness polls before each list packet, red-pointer `frame`, `jobEnd`, hex built without byte arrays |
| `plugins/k40-nano-driver` | USB with a CH341 `init` request, `packet` operations confirmed through the status with resends, a position counted from home, an `.egv` file, an M3-only device setting |
| `plugins/moshiboard-driver` | The same CH341 transport, a program per layer with `poll` and `fail` codes, mirrored and swapped axes |
| `plugins/newly-driver` | USB `announce` (length on an interrupt endpoint before each write), no status capability and `estimatedMs` |
| `plugins/bsl-galvo-driver` | Commands and data on different endpoints (`ep`, `replyEp`, `endpoints`, `clearHalt`), an unlock replay in `connect` with timed steps, jobs paced in time with `delayMs`, the stop finished in `jobEnd` |

Questions are welcome on [Discord](https://discord.gg/SSr8VHh7EJ) and in the [issues](https://github.com/KizamuBeam/kizamubeam-plugins/issues).
