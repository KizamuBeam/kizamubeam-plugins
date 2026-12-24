# BJJCZ galvo driver (experimental)

Driver plugin for galvo lasers with a BJJCZ (LMC) board, the ones EZCAD2 drives, directly over USB (9588:9899, bulk endpoints 0x02/0x88). Desktop only.

- Fiber, CO2 and UV sources (power and frequency are sent differently), pulse frequency, delays, flip and swap of the axes in the device settings. The work area is the lens field (preset: 110 × 110 mm).
- Connect sends the board's start-up as EZCAD2 does (identity correction table, modes, port off).
- Status (busy, paused), jog, move and home point the galvo; pause and resume.
- **Frame** traces the outline with the red pointer (as often as set in the device settings).
- Jobs: one marking list, sent in 3 KB packets as the board gets ready; it starts once more than two packets are queued. A fiber source's master oscillator is switched on for the job and off afterwards, also after **Stop**.
- **Stop**: stop execution, reset the list.

Windows needs the WinUSB driver on the board instead of the EZCAD driver (install it with [Zadig](https://zadig.akeo.ie/)); EZCAD can't use the board until you switch back. Linux needs a udev rule (see KizamuBeam's manual, Driver plugins).

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay)'s `er-galvo` crate by Walter Senekal (GPL-3.0-or-later), built after the open-source [balor](https://gitlab.com/bryce15/balor) project and [MeerK40t](https://github.com/meerk40t/meerk40t)'s galvo driver. The tests in `test/` check that this driver writes the same marking lists (fiber and CO2), red-light list, packets and coordinates as EtchRay (commit bdb1007), and the upload, start-up, status and stop sequences. It also ran end to end (connect, move, frame, a five-packet job) against a simulated board in KizamuBeam's driver host.

**Neither this port nor EtchRay's galvo code is known to have run on a real board.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Start with low power and keep the EZCAD values of your machine (frequency, delays, lens size) at hand.
