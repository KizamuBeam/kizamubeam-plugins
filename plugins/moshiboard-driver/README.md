# Moshiboard driver (experimental)

Driver plugin for CO2 lasers with a Moshiboard (MS10105 V4.xx, the board MoshiDraw drives), directly over USB (CH341 bridge 1a86:5512, bulk endpoints 0x02/0x82, the same chip as the K40's Lihuiyu boards). Desktop only.

- Each layer goes to the board as one vector program at the layer's speed (1–256 mm/s): the driver waits until the board is ready (status 205), sends the program and waits until it has run. A board that reports an error (237) or a reset (239) ends the job.
- Home, jog, move and **Frame** (the outline, at the travel speed) are short programs too.
- **Power is set on the machine's knob**: the Moshiboard has no software power control. It has no pause either.
- Device settings: travel speed, mirror X/Y and swap X/Y for machines whose axes run differently.
- **Stop** sends the board's emergency stop.

Windows needs the WinUSB driver on the board instead of the CH341/MoshiDraw driver (install it with [Zadig](https://zadig.akeo.ie/)); MoshiDraw can't use the board until you switch back. Linux needs a udev rule (see KizamuBeam's manual, Driver plugins).

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay)'s `er-moshi` crate by Walter Senekal (GPL-3.0-or-later), which adapted it from [MeerK40t](https://github.com/meerk40t/meerk40t)'s `moshi` module (MIT). The tests in `test/` check that this driver writes the same programs and USB writes for jobs (three layer sets, with and without mirrored or swapped axes), moves, home, frame and stop as EtchRay (commit a3b429f, reference in `test/etchray-reference.json`).

**Neither this port nor EtchRay's Moshiboard code is known to have run on a real board.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Start with low power on the knob.
