# NewlyDraw driver (experimental)

Driver plugin for CO2 lasers with a Newly board (the one NewlyDraw drives), directly over USB (0471:0999). Desktop only.

- Jobs are Newly's HPGL-like text: the driver first traces the job's bounding box with the laser off, then cuts the paths at each layer's speed and the cut's power (scaled below the **Power at 100 %** setting, 20 % by default, as in MeerK40t). Currents (VP/VK), PWM and its frequency are device settings.
- Home, jog, move, **Frame** (the bounding rectangle with the laser off), pause and resume.
- **The board reports neither its position nor its status.** The driver counts the position from home (the board homes when switched on), and the app takes a job as done once the driver's time estimate has passed. After **Stop**, home again before moving.
- Every write is announced as the board expects (length on interrupt endpoint 0x01, go-ahead on 0x81, then the data on bulk 0x02); KizamuBeam does this from the manifest's `transport.usb.announce`.

Windows needs the WinUSB driver on the board instead of the NewlyDraw driver (install it with [Zadig](https://zadig.akeo.ie/)); NewlyDraw can't use the board until you switch back. Linux needs a udev rule (see KizamuBeam's manual, Driver plugins).

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay)'s `er-newly` crate by Walter Senekal (GPL-3.0-or-later), which adapted it from [MeerK40t](https://github.com/meerk40t/meerk40t)'s `newly` package (MIT). The tests in `test/` check that this driver writes the same job streams (MeerK40t's rectangle fixture, three layers with PWM, mirrored and swapped axes), 4 KB packets, rapid moves, frames and realtime commands as EtchRay (commit a3b429f, reference in `test/etchray-reference.json`). One deliberate difference: after a move EtchRay counts from the unrounded point it was sent to, this driver from the whole mils the board actually moved, so a later move can differ by one mil.

**Neither this port nor EtchRay's Newly code is known to have run on a real board.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Start with low power.
