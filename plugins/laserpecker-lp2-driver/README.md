# LaserPecker 2 driver (experimental)

Driver plugin for the LaserPecker 2 over its USB cable (CH340 serial chip, 1A86:7523, 460800 baud).

- Status (engraving, idle, preview, temperature alarm), pause and resume.
- **Frame** traces the design's bounding box with the preview light, for the time set in the device settings (0 = until **Stop**).
- Jobs as line work: one G-code file per layer, each uploaded and started with the layer's power and speed once the previous one has finished (the LP2 takes one file at a time). Speed: 100 % = 600 mm/s, as EtchRay assumes. Passes are already in the moves.
- **Stop** ends the job and the preview (`job state End` + `idle`).
- A device preset "LaserPecker 2" (100 × 100 mm field) comes with the pack.

Not yet: images as bitmaps (fills and images are sent as lines), the electric roller, the machine's own settings (beep, touch buttons). Coordinates are mm from the top-left corner of the field.

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay)'s `er-lp2` crate by Walter Senekal (GPL-3.0-or-later), which worked it out from USB captures of the LP2's own app and tested it on the machine. The tests in `test/` check that this driver writes the same file, start, preview, pause and status bytes as EtchRay (commit bdb1007), and the upload sequence step by step. It also ran end to end (connect, frame, a two-layer job) against a simulated LP2 in KizamuBeam's driver host.

**This port has not been run on a real LP2.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Please report how it behaves on your machine.
