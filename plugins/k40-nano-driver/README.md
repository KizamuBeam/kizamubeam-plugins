# K40 driver (Lihuiyu M2/M3 Nano, experimental)

Driver plugin for K40 CO2 lasers with a Lihuiyu Nano board (M2, M3, B2 and the older A/B/M boards), the ones LaserDRW and K40 Whisperer drive, directly over USB (CH341 bridge 1a86:5512, bulk endpoints 0x02/0x82). Desktop only.

- Choose the board in the device settings (it is printed on the board; most current K40 have an M2). On an M3 you can let the board set the power per layer (hardware PWM, `AT1` codes) with your tube's maximum current in %; other boards fire at the power set on the machine's dial.
- Jobs are LHYMICRO-GL text, sent in 30-byte packets with a CRC. Before each packet the driver waits until the board reports it is ready, and a packet the board refuses (checksum) is sent again, up to three times. After a job the driver waits until the board reports it has finished.
- Connect checks that the board answers (and recognises a Moshiboard, which needs its own driver). **Home** first: the board reports no position, so jog and move work only after Home, and the head's position is counted from there. After **Stop** you need to home again.
- Speeds up to 140 mm/s; very slow speeds below the board's limit are refused with a message.
- Pause and resume; **Stop** sends the board's stop and unlock sequence.
- Save the job as an `.egv` file (K40 Whisperer, MeerK40t), starting from home.

Windows needs the WinUSB driver on the board instead of the CH341/LaserDRW driver (install it with [Zadig](https://zadig.akeo.ie/)); LaserDRW and K40 Whisperer's default setup can't use the board until you switch back. Linux needs a udev rule (see KizamuBeam's manual, Driver plugins).

## Source and testing

The protocol is ported from [EtchRay](https://github.com/waltersenekal/EtchRay)'s `er-k40` crate by Walter Senekal (GPL-3.0-or-later), which adapted it from [Tlaku](https://github.com/jahziel1/tlaku) (MIT) and [MeerK40t](https://github.com/meerk40t/meerk40t) (MIT). The tests in `test/` check that this driver writes the same speed codes (all boards, 1–140 mm/s), LHYMICRO-GL streams, packets with CRC, rapid moves, home, pause, M3 PWM and stop sequence as EtchRay (commit a3b429f, reference in `test/etchray-reference.json`).

**This port has not run on a real board.** The manifest marks it `experimental`, so the laser stays locked until you unlock it for the device. Start with low power on the dial and keep the lid closed.
