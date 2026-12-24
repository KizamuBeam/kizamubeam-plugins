# BSL / SeaCAD galvo driver (experimental)

Driver plugin for galvo lasers with a BSL / SeaCAD DBK2JP board (Cypress FX2LP, USB 04b4:1004, the board BslApp drives), used by some cheaper fiber, CO2 and UV galvo lasers. Desktop only.

- **Connect** quiets the board, resets it and replays its unlock exchange (the encryption LED goes from red to green): the board's ATSHA204A authentication chip answers a captured challenge again, as CtrlBSL does. If the board still reports locked, the connection is refused.
- Fiber (power as the parallel power word, optional MOPA pulse width in ns), CO2 (with tickle) and UV sources; pulse frequency in the device settings (1–40 kHz). The work area is the lens field (preset: 110 × 110 mm); mirror and swap the axes in the device settings.
- Status (ready or marking), jog, move and home point the galvo; **Frame** traces the outline with the red pointer (as many rounds as set).
- Jobs are streamed in real time: 256 vectors per write, the board's queue kept about 150 ms ahead, as EtchRay does. A vector lasts at most 65.5 ms, so longer ones are split into equal pieces. No pause.
- **Stop** closes the laser gate, clears the queue and resets the board, then switches every laser output off.

Windows needs the WinUSB driver on the board instead of the Cypress CYUSB3 driver (install it with [Zadig](https://zadig.akeo.ie/)); BslApp can't use the board until you switch back. Linux needs a udev rule (see KizamuBeam's manual, Driver plugins).

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay) by Walter Senekal (GPL-3.0-or-later): its BSL controller in `er-galvo` and its `er-bsl` crate, which is [CtrlBSL](https://github.com/gamerpaddy/CtrlBSL) by gamerpaddy (WTFPL), who reverse-engineered the board. The tests in `test/` check that this driver writes the same connect and unlock sequence, status request, jobs (CO2, fiber with MOPA pulse width, UV in several chunks), moves, red-pointer frame and stop as EtchRay (commit a3b429f, reference in `test/etchray-reference.json`), and the pacing between writes.

CtrlBSL was verified on one DBK2JP board, CO2 and fiber; UV is unverified there. **This port has not run on a real board.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Start with low power and short vectors.
