# Custom Case (`org.kizamubeam.custom-case`)

Freeform stacked laser-cut electronics enclosure builder for KizamuBeam.

## Features

- **Any closed outer contour** taken directly 1:1 from your KizamuBeam canvas selection (coffin, handheld, badge, ergonomic curve, imported SVG, …).
- **36 built-in maker modules** across 6 categories:
  - **MCUs:** Seeed XIAO (ESP32-S3/C3/RP2040/nRF52840), ESP32-C3 SuperMini, Raspberry Pi Pico/W, Wemos D1 Mini, ESP32 DevKit 30P/38P, Arduino Pro Micro, Arduino Nano
  - **Displays:** OLED 1.3" (SH1106), OLED 0.96" (SSD1306), TFT 1.44", TFT 1.8", E-Paper 2.13", LED Matrix 8×8
  - **Input:** 3× 6×6 Tactile Row, 6×6 & 12×12 Tactile Buttons, Cherry MX, Kailh Choc V1, EC11 Rotary Encoder, SS-12D00 Slide Switch, 3 mm / 5 mm LEDs
  - **Power:** LiPo 502030, 602030, 603450, 803040, 18650 Holder, CR2032 Holder, TP4056 USB-C Charger, USB-C Breakout
  - **Audio & Sensors:** 12 mm Piezo Buzzer, 20×14 mm Mini Speaker, BME280/SHT31, 3.5 mm Audio Jack
  - **Free parametric shapes:** Rectangular pocket, round pocket, front window
- **Solid-pocket OR hollow retainer construction (`pockets` / `hollow_tabs` / `hollow_cradle`) & pinheader/plug clearances:** Choose classic solid plates with pockets or lightweight hollow middle shells with outer wall + fastener bosses + component retainers (corner/side **retainer tabs** with mounting-hole standoffs or continuous thin **component cradles**, bridged cleanly to the outer wall). Each placed component can override its retainer individually (`auto`, `tabs`, `cradle`, `tabs_shelf`, `cradle_shelf`, `none`). Built-in displays and buttons include toggleable pinheader/solder-leg relief pockets and extra outer USB plug-boot clearance.
- **Cable channels & edge ports (2-point drag + slanted-edge align):** Drag either endpoint of a cable channel directly between compartments, or press **`E`** (or click **Edge**) to align components/ports perpendicular or parallel to the nearest slanted contour edge.
- **Interactive surface with true contours & magnetic snapping:** Components render with their real polygon outlines, drill holes, acrylic recess, and port arrows; dragging snaps magnetically to centre axes, neighbour components, and mirrored fastener positions with live guide lines (`Shift` = fine free-move).
- **Separate acrylic display window (Page 2):** Displays automatically generate a matching clear acrylic window on `page: 1` plus a recessed pocket behind the front plate.
- **Removable back-cover pry notch & lanyard eyelet:** Automatic fingernail notch on the back plate when magnets are used (or explicit side choice), plus an optional corner lanyard/keychain through-hole with an internal middle-layer cord slot.
- **Freeform fasteners:** Auto-placed along any contour and draggable on the canvas — including **hidden rear screws** (keeping the front plate completely clean for decorative engravings!), through-bolts, threaded inserts, alignment dowels, and snap-on magnets.
- **App-wide synced custom library (Dialog v8):** Import custom components once (JSON, SVG with true elliptical arcs, KiCad `.kicad_mod`/`.kicad_pcb` with true circular arcs, 3D STL/OBJ via `host.slice`, or canvas selection) and reuse them across all projects; placed custom components are also embedded inside the `.kzb` project file for full portability.

## Supported Custom Component Import Formats

### 1. Open JSON Format (`.json`)

Import a single component object or a library bundle (`kizamubeam-components` v1):

```json
{
  "format": "kizamubeam-components",
  "version": 1,
  "components": [
    {
      "id": "my_oled_module",
      "name": "Custom OLED 1.3\"",
      "shortLabel": "OLED",
      "category": "display",
      "width": 35.6,
      "depth": 33.8,
      "height": 6.0,
      "defaultMount": "front",
      "acrylicWindow": { "w": 35.0, "h": 21.5, "r": 1.2, "ledge": 2.0 },
      "zones": [
        { "role": "front", "shape": { "kind": "rect", "w": 31.5, "h": 17.5, "r": 0.8 } },
        { "role": "recess", "shape": { "kind": "rect", "w": 35.2, "h": 21.8, "r": 1.2 }, "z0": 0, "z1": 2.5 },
        { "role": "pocket", "shape": { "kind": "rect", "w": 35.6, "h": 33.8, "r": 1.0 }, "z0": 0, "z1": 6.0 },
        { "role": "hole", "shape": { "kind": "holes", "pts": [[-15, -14.5], [15, -14.5], [15, 14.5], [-15, 14.5]], "dia": 2.2 }, "z0": 0, "z1": 6.0 }
      ]
    }
  ]
}
```

Zone roles:
- `front` — cuts through the front plate (L1)
- `back` — cuts through the back plate (Ln)
- `recess` — recessed ledge pocket behind the front plate (e.g. acrylic lens)
- `pocket` — internal cavity across middle layers overlapping `[z0, z1]`
- `hole` — mounting holes overlapping `[z0, z1]`
- `port` — breakout channel extending outward in `dir` (`top` | `bottom` | `left` | `right`) past the outer contour

### 2. SVG (`.svg`)

Reads `<rect>`, `<circle>`, `<ellipse>`, `<polygon>`, `<polyline>`, and `<path>` in real mm (`viewBox` + `width`/`height`). Optional role hints via `data-role`, `id`, `class`, or stroke color:
- `front` / green → front plate opening
- `port` / red → edge breakout
- `recess` / `acrylic` → recess pocket
- `hole` / `drill` / circles ≤ 4.5 mm → mounting hole
- everything else → component pocket

### 3. KiCad (`.kicad_mod` & `.kicad_pcb`)

- `.kicad_pcb`: extracts `Edge.Cuts` board outline + mounting holes (`np_thru_hole` / `thru_hole` ≥ 1.4 mm)
- `.kicad_mod`: extracts `F.CrtYd` / `F.Fab` / `F.SilkS` outline + mounting drill holes

### 4. 3D Models (`.stl` / `.obj`)

Uses KizamuBeam's native `host.slice` to slice any 3D component mesh across its real mm height into contoured multi-Z pocket zones.

### 5. Canvas Selection

Select any closed vector shape(s) directly in KizamuBeam and click **Selection as component** to add it to your synced library.
