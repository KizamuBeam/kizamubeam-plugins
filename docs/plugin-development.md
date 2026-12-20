# Plugin developer guide

This guide walks you through writing, testing and publishing a plugin for [KizamuBeam](https://github.com/KizamuBeam/kizamubeam): what a plugin is, how this repository is laid out, how to describe a plugin in `plugin.json`, how to write its code in TypeScript or Rust, how to test it, how to version it without breaking anyone's projects, and how it reaches users through the catalogue.

Writing a driver for a laser controller? Read the [driver plugin guide](driver-development.md) after sections 1, 2 and 4.

It is the practical companion to the **API reference** in the main repository, [`docs/plugins.md`](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md). This guide explains the workflow and the reasoning and links to the reference for every exact field, limit and schema; it does not repeat them. If you are an AI coding agent, read [AGENTS.md](../AGENTS.md) first.

**Contents**

1. [What a plugin is](#1-what-a-plugin-is)
2. [Setup](#2-setup)
3. [Your first plugin in ten minutes](#3-your-first-plugin-in-ten-minutes)
4. [The pack manifest](#4-the-pack-manifest-pluginjson)
5. [Parameters, texts and translations](#5-parameters-texts-and-translations)
6. [Writing the code](#6-writing-the-code)
7. [Host functions: using the app's building blocks](#7-host-functions-using-the-apps-building-blocks)
8. [Richer dialogs](#8-richer-dialogs)
9. [Other plugin types: path tools and image filters](#9-other-plugin-types-path-tools-and-image-filters)
10. [Rust and WebAssembly](#10-rust-and-webassembly)
11. [Testing](#11-testing)
12. [Versioning and compatibility](#12-versioning-and-compatibility)
13. [Publishing: from pull request to catalogue](#13-publishing-from-pull-request-to-catalogue)
14. [Troubleshooting](#14-troubleshooting)
15. [Examples to learn from](#15-examples-to-learn-from)

---

## 1. What a plugin is

A KizamuBeam plugin **computes geometry from parameters**. The user opens it from the Toolbox, fills in a dialog, and gets laser-ready parts on the canvas. Later they can double-click the parts, change a value and get new parts. Generators such as gears, boxes, puzzles and rulers are all plugins; even the app's own built-in generators ship as a plugin pack.

Three ideas shape everything else:

- **JSON in, JSON out.** The app calls functions of your plugin (`validate`, `generate`, and optionally a few more) with plain data, and your plugin answers with plain data: parts made of paths in millimetres, a list of problems, rows for an info table. Nothing else.
- **A sandbox.** Every plugin runs in its own Web Worker, inside QuickJS (for JavaScript/TypeScript) or as a bare WebAssembly module (for Rust). It cannot reach the DOM, files, the editor, the machine or the network. The app checks every answer against a strict contract before anything reaches the drawing, and stops plugins that run too long or use too much memory.
- **The app owns the user interface.** You *describe* the dialog in the manifest (fields, sections, rules for showing fields, lists, buttons, a drawing surface), and the app draws it with its own controls, units, formula fields, undo and keyboard handling. Plugins never ship HTML, CSS or UI code.

What the plugin cannot do itself, the app offers as **host functions**: boolean operations, offsets, curve fitting, tracing, nesting, wood joints, living hinges, design checks, 3D slicing, and (with the user's consent) fetching data from declared servers. Section 7 covers them.

Because all state lives in the parameters, saving, undo, project formulas, reopening a project and the AI/MCP interface work the same for plugins as for anything built in.

### Plugin types

| `type` | What it does | Main function |
| --- | --- | --- |
| `generator` | Parameters → new parts (one part with `"kind": "part"`, any number with `"kind": "assembly"`) | `generate` |
| `pathtool` | Parameters + selected shapes → shapes that replace them | `apply` |
| `imagefilter` | Parameters + selected image (grayscale) → new image | `apply` |
| `analyzer` | Parameters + selected objects, page or document (paths, images, layer settings, job estimate) → info, table, marks; changes nothing | `apply` |
| `driver` | A laser controller the app doesn't know: commands and jobs → the controller's bytes, replies → status | `encodeCommand`, `decode`, `encodeJob` |

Most plugins are generators. Path tools and image filters are covered in [section 9](#9-other-plugin-types-path-tools-and-image-filters).

### Packs

Plugins are delivered inside an **extension pack**, a `.kzp` file (JSON). One pack can hold several plugins, and packs can also carry device presets, templates and materials (see the reference [`docs/packs.md`](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/packs.md)). In this repository, each folder under `plugins/` is one pack, described by its `plugin.json`. The build script turns it into `dist/<pack id>.kzp`, and the catalogue publishes it so users can install it from **Extensions** in the app.

---

## 2. Setup

You need:

- **Node.js 20 or newer** and npm.
- For Rust plugins: stable Rust and the WebAssembly target, `rustup target add wasm32-unknown-unknown`.
- For the catalogue check and trying your plugin in the app: a checkout of the main repository next to this one, and the app itself (a release, or `npm run tauri dev` in the main repository).

```bash
git clone https://github.com/KizamuBeam/kizamubeam-plugins.git
git clone https://github.com/KizamuBeam/kizamubeam.git      # optional, for plugin:check and the app
cd kizamubeam-plugins
npm install
```

### What is where

| Path | Purpose |
| --- | --- |
| `plugins/<slug>/` | One plugin pack: `plugin.json`, `src/`, optional `test/`, `icon.png`, `preview.png`, `README.md` |
| `sdk/ts/` | TypeScript SDK: types, `definePlugin`, shape helpers, `random`, a single-stroke font, typed `host` |
| `sdk/rust/` | Rust SDK, crate `kzb-plugin`: `Plugin` trait, builders, `export_plugin!` |
| `templates/typescript/`, `templates/rust/` | Minimal working plugins (a name tag) to start from |
| `scripts/create-plugin.mjs` | Interactive scaffolding (`npm run create`) |
| `scripts/plugin-pack.mjs` | Builds a plugin from source and writes its `.kzp` (`npm run pack`) |
| `scripts/validate.mjs` | Builds every plugin and the TypeScript template (`npm test`) |
| `scripts/build-catalog.mjs` | Builds and signs `catalog.json` from all packs (used by CI) |
| `.github/workflows/pages.yml` | Publishes the catalogue on every push to `main` |

The SDKs here are copies of `plugins/sdk/` in the main repository, which is where they are maintained. When the app gains a feature, the SDK there is updated first and then mirrored here.

### Commands

| Command | What it does |
| --- | --- |
| `npm run create` | Scaffolds `plugins/<slug>/` (asks for name, language, type, category). `node scripts/create-plugin.mjs <slug> --template ts\|rust --type part\|assembly\|pathtool [--category <id>] --yes` for no questions. |
| `npm run pack -- plugins/<slug>` | Builds the code with the recipes in `build` and writes `plugins/<slug>/dist/<pack id>.kzp` |
| `npm test` | Builds and checks every plugin and the template; this is what CI runs |
| `node --test plugins/<slug>/test/*.test.mjs` | Runs a plugin's own tests |
| `npm run plugin:check ../kizamubeam-plugins/plugins/<slug>` | **In the main repository** (after `npm ci` there): the same check the catalogue relies on |

---

## 3. Your first plugin in ten minutes

1. **Scaffold.**

   ```bash
   npm run create
   ```

   Pick a slug (for example `coaster`), TypeScript, type `part`, and a category. You get `plugins/coaster/plugin.json` and `plugins/coaster/src/index.ts`, a rounded rectangle with width, height and corner radius. (Or copy `templates/typescript` to `plugins/coaster` by hand.)

2. **Give it your own id.** The scaffold uses `com.example.<slug>`. In `plugin.json`, set the pack `id` and the plugin entry's `id` to an id in a namespace you own, such as `io.github.<your-user>.coaster`. Plugins maintained by the KizamuBeam project use `org.kizamubeam.<slug>`. Fill in `author` and the `name`/`description` in English (and German if you can).

3. **Change the geometry.** In `src/index.ts`, `generate` returns the parts. For a round coaster with a ring engraved on top:

   ```ts
   import { definePlugin, circle, mm, type Issue } from '../../../sdk/ts';

   interface P { [k: string]: number | string | boolean; diameter: number; ring: number }

   definePlugin<P>({
     validate(p) {
       const out: Issue[] = [];
       if (p.ring * 2 >= p.diameter) out.push({ key: 'ring', level: 'error', code: 'ring-too-large' });
       return out;
     },
     generate(p) {
       const r = p.diameter / 2;
       return {
         parts: [{ key: 'coaster', subs: [circle(0, 0, r)], marks: [circle(0, 0, r - p.ring)], at: { x: 0, y: 0 } }],
         info: [['area', `${mm(Math.PI * r * r)} mm²`]],
       };
     },
   });
   ```

   Then update `params` and `texts` in `plugin.json` to match (`diameter`, `ring`, the issue code `ring-too-large`, the info label `area`).

4. **Build the pack.**

   ```bash
   npm run pack -- plugins/coaster
   ```

5. **Try it in the app.** Open **Extensions** in KizamuBeam, install `plugins/coaster/dist/<id>.kzp` from file (or drag it onto the window), and find the plugin in the Toolbox under its category. Unsigned local packs install with a warning; that is expected.

6. **Check it like the catalogue does.**

   ```bash
   cd ../kizamubeam && npm ci   # once
   npm run plugin:check ../kizamubeam-plugins/plugins/coaster
   ```

7. **Open a pull request** (section 13).

---

## 4. The pack manifest (`plugin.json`)

`plugin.json` is the pack as it will be published, plus a `build` list, and with file references (`"@dist/plugin.js"`, `"@icon.png"`) that `npm run pack` replaces by the file contents. A trimmed real example:

```jsonc
{
  "format": "kizamubeam-pack",      // always this
  "formatVersion": 2,               // 2 = the pack contains plugins (older apps refuse it with an update hint)
  "id": "org.kizamubeam.rounded-box",
  "version": "0.2.0",               // semver of the pack; grows with every change (section 12)
  "minApp": "2.9.8",                // oldest app version that can use it (section 12)
  "name": { "en": "Rounded box", "de": "Box mit runden Kanten" },
  "description": { "en": "Box with rounded corners from one bent wall strip…" },
  "author": "KizamuBeam",
  "homepage": "https://github.com/KizamuBeam/kizamubeam-plugins/tree/main/plugins/rounded-box",
  "build": [{ "esbuild": "src/index.ts", "out": "dist/rounded-box.js" }],
  "plugins": [
    {
      "id": "org.kizamubeam.rounded-box",  // stored in users' projects; never change it
      "type": "generator",
      "kind": "assembly",                  // part = exactly one part, assembly = any number
      "api": 1,                            // call protocol
      "version": 1,                        // version of the PARAMETERS (integer; section 12)
      "runtime": "js",                     // js or wasm
      "code": "@dist/rounded-box.js",      // filled in by npm run pack, with its sha256
      "category": "box",
      "icon": "box",                       // app icon name, fallback for iconImage
      "host": ["hinge", "nest"],           // host functions the code calls
      "context": ["workArea"],             // context the plugin may ask for
      "fit": { "kind": "slot", "play": "clearance" },
      "dialog": { "version": 1 },
      "preview": { "center": true },
      "params": [ { "key": "width", "type": "length", "min": 20, "max": 2000, "def": 160 } ],
      "texts": { "en": { "name": "Rounded box", "width": "Width" }, "de": { "name": "Box mit runden Kanten", "width": "Breite" } }
    }
  ]
}
```

### Pack-level fields

| Field | Notes |
| --- | --- |
| `format`, `formatVersion` | `"kizamubeam-pack"` and `2` |
| `id` | Reverse-domain, lowercase, at least one dot. Must be unique across all catalogues. The `.kzp` file is named after it. |
| `version` | Semver (`1.4.0`, `2.0.0-beta.1`). The app offers an update only when this grows. |
| `minApp` | Optional, but set it whenever you use something recent (section 12). |
| `name`, `description` | Shown in the Extensions window and the catalogue; a string or an object by language. |
| `author`, `homepage` | Optional; `homepage` usually points at the plugin's folder here. |
| `build` | Build recipes, removed from the published pack. Only two fixed recipes exist (no free shell commands, so CI only runs known tools): `{ "esbuild": "src/index.ts", "out": "dist/x.js" }` and `{ "rust": ".", "out": "dist/x.wasm" }`. |
| `plugins` | One entry per plugin. |

### Plugin entry fields

The full list with every option is in the reference under [Manifest](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#manifest). The ones you will touch most:

- **`id`**: the generator id saved with every part in users' projects. In this repository it equals the pack id. Changing it orphans every saved part, so treat it as permanent.
- **`version`**: an integer, the version of your *parameter schema*, not of the code. It only goes up when saved parameters need translating (section 12).
- **`runtime` / `code`**: `"js"` with `"@dist/plugin.js"`, or `"wasm"` with `"@dist/plugin.wasm"`.
- **`host`**: every host function you call. Calling one that is not listed fails with `host-not-allowed`.
- **`context`**: `"material"` and/or `"workArea"`, if the plugin wants to read them (section 7).
- **`dialog.version`**: the dialog schema you need (section 8). Without it, 1 is assumed.
- **`category`** (and for a custom category `categoryIcon` and texts `category.label`): where the plugin appears in the Toolbox and how the Extensions window filters it. Built-in ids: `mech`, `box`, `model3d`, `cad`, `join`, `arrange`, `text`, `image`, `laser`, plus `decor`, `games`, `signs`, `measure`. A custom id matches `^[a-z][a-z0-9-]{1,31}$` and must not be `all`, `fav`, `recent` or `pack`. Without a category, the plugin is listed under "From extensions".
- **`icon`**, **`iconImage`**, **`previewImage`**: see below.
- **`fit`**, **`assemblyCheck`**: tell the app's design check and material calibration which parameter is the joint play, and let the assembly check look at your parts as one assembly (needs 3D `poses`). See [How the app uses a plugin generator](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#how-the-app-uses-a-plugin-generator).
- **`inputs`**: offer the plugin when the user imports a 3D model, or open it with the current selection.
- **`network`**: declared servers for `host.fetch` (section 7).

### Icon and preview picture

- `"icon"` is the name of one of the app's own icons and is always worth setting: older apps and missing pictures fall back to it.
- `"iconImage": "@icon.png"`: a square PNG, 32–512 px, at most 128 KB, ideally 128 or 256 px with a transparent background. It replaces the icon on the Toolbox tile.
- `"previewImage": "@preview.png"`: PNG or JPEG, 120–2048 px per side, aspect ratio at most 3:1, at most 512 KB. Shown in the Extensions window and in the catalogue before installing.

The app rejects a pack whose pictures break these rules, so `plugin:check` will tell you. Details: [Icon and preview picture](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#icon-and-preview-picture).

---

## 5. Parameters, texts and translations

### Parameters

`params` lists the fields of the dialog, in order. Types: `length` (mm), `angle` (degrees), `int`, `number`, `enum`, `bool`, `text` and `data` (hidden; JSON or other text the plugin manages, for example list rows). Numbers have `min`, `max` and `def`. Useful extras:

- `"advanced": true` moves a field into the collapsed "Advanced" section; `"section": "<text key>"` groups fields under a heading.
- `"showIf": { "eq": ["hole", true] }` shows a field only when a rule holds. The rule language (`eq`, `ne`, `lt`, `le`, `gt`, `ge`, `in`, `and`, `or`, `not`) is evaluated by the app; none of your code runs to decide visibility.
- `"resetOnNew": true` starts every new part at `def` instead of the last used value (good for things like a seed).
- A `data` parameter with `"resource": "model3d"` or `"resource": "image"` holds the id of a 3D model or image the app keeps for you (section 8).

Keep all values inside ±100 000; the app refuses larger numbers. Think about units: a `length` is always millimetres in your code, whatever the user sees.

Design parameters for **reproducibility**. If the plugin uses randomness, add a `seed` parameter (an `int`), seed `random(seed)` from the SDK with it, and offer a button or `resetOnNew` for a fresh seed. The same parameters must always give the same parts.

### Texts

Plugins never put user-facing sentences in code. The code returns **codes** (an issue `{ code: 'hole-too-large', values: { max: 21 } }`, an info label `'area'`), and the manifest's `texts` turns them into words in the user's language:

```json
"texts": {
  "en": { "name": "Name tag", "desc": "Tag with rounded corners…", "keys": "label tag keychain",
          "label": "Name tag {width} × {height}", "width": "Width",
          "hole-too-large": "The hole is too large: at most {max} mm.", "area": "Area" },
  "de": { "name": "Namensschild", "width": "Breite", "hole-too-large": "Das Loch ist zu groß: höchstens {max} mm.", "area": "Fläche" }
}
```

The important keys:

| Key | Used for |
| --- | --- |
| `name` (required), `desc`, `keys` | Toolbox tile name, tooltip, extra search words |
| `label` | Name in the Objects window, with `{param}` placeholders |
| `<param>`, `<param>.title` | Field label and tooltip |
| `<param>.<option>` | Label of an enum option |
| `part.<key>` | Name of an assembly part |
| any issue or info code | The message, `{name}` filled from `values` |
| `category.label`, `category.chip` | Name of a custom category |

Rules worth knowing before the app refuses your pack:

- `en` is required. Every text the app might show should exist in English; `plugin:check` warns about missing ones. German (`de`) is expected for plugins in this repository; Italian (`it`) and other languages are welcome.
- Every key must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$`. Since enum options become keys (`<param>.<option>`), an option value like `"3/4"` or `"two words"` cannot be used as is. Give such options as `["value", "text key"]` pairs.
- A missing text falls back to its key, so a typo shows up as a raw code in the dialog.
- Numbers you pass in `values` are formatted in the user's number format by the app.

The full set of text forms (lists of texts, nested codes, the `plugin-text` code) is in the reference under [Texts in answers](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#calls).

---

## 6. Writing the code

### The functions the app calls

A generator must have `validate` and `generate`; everything else is optional:

| Function | When | Typical use |
| --- | --- | --- |
| `validate(params)` | On every change | Return issues; any `error` disables OK and skips `generate` |
| `generate(params)` | After `validate` found no error | Return `{ parts, info, label?, labels?, poses?, distribute? }` |
| `view(params)` | On every change | Suggestions for empty text fields, a short text per list row |
| `onChange({ key, old, params })` | When the user commits a field | Patch other fields, or ask a question inside the dialog |
| `onEvent({ action, params, inputs, row?, surface? })` | A dialog button was pressed | Read a selection, an image, a file; patch parameters |
| `draw(…)`, `onSurface(…)` | Dialogs with a drawing surface | Draw an editor and react to pointer events |
| `open(params)`, `close()` | Dialog opened or closed | Prepare and drop caches for a session |
| `migrate({ params, from })` | A project with older parameters is opened | Translate old parameters (section 12) |
| `resource({ kind, id, data })` | Before a call that needs a 3D model or image | Decode and keep it by id |

Exact inputs and outputs: [Calls](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#calls).

In TypeScript, register them with `definePlugin({ … })` from the SDK, which sets `globalThis.plugin`. The SDK's types (`Plugin`, `GenResult`, `Part`, `SubPath`, `Issue`, `Drawing`, …) describe every input and answer, so let the compiler guide you.

### Geometry

- Coordinates are **millimetres, y pointing down**.
- A part is `{ key, subs, at, marks?, page? }`. `subs` are its cut paths in the part's own coordinates (centred on the origin by convention), `at` is where the app should place it, and `marks` are engravings on the part (the app puts them on a separate layer and groups them with the part). `key` must be unique within the result.
- A sub-path is `{ closed, nodes: [{ x, y, cin?, cout?, smooth? }] }`. `cin` and `cout` are the absolute positions of the Bézier handles before and after the node. Prefer real curves over many short line segments: they are smaller, cut more smoothly and stay editable.
- The SDK helpers `rect`, `roundedRect`, `circle`, `polygon`, `regular` and `strokeText` (a single-stroke font for engraved digits and short labels; plugins cannot use the app's fonts) cover the basics. `mm(v)` rounds a number for an info row.
- For an assembly, return several parts. If they should appear on separate pages or be spread over the work area, use `page` and `distribute`. For the 3D view, return `poses` that say where each part sits in space; see `GenResult.poses` in the SDK and the box plugins for examples.

### Validation and errors

Check the parameters in `validate` and return issues with a `key` (the field to highlight), a `level` (`error` or `warn`), a `code` and `values`. Errors block OK; warnings are shown but allowed. Only throw (`throw new Error('some-code')`) for situations validation could not foresee; the code is then shown as the error.

### Rules for plugin code

- **Deterministic output.** The catalogue check generates every plugin twice and compares the results byte for byte. Do not use `Math.random()`, the clock or anything else that changes between runs in the geometry.
- **Parameters are the only input to the geometry.** The app may restart your Worker at any time, so caches (from `open` or `resource`) are allowed but the result must not depend on them.
- **Stay fast.** Limits: `validate` 10 s, `generate` 30 s, `view`/`onChange` 2 s, `onSurface` 5 s, `migrate` 2 s, 512 MB memory, 8 MB of code, at most 2000 parts and 500 000 nodes. QuickJS is about 10–20× slower than native code, so use host functions for heavy work (nesting, booleans, slicing). Report progress with `host.progress(0.5)` during long computations; the user can then see it and cancel.
- **One self-contained script.** esbuild bundles `src/index.ts` and everything it imports into a single IIFE. There is no Node, no browser API, no `fetch`, no top-level `await`. npm packages are possible if they are pure computation and their licence is GPL-3.0-compatible, but every byte ends up in the pack, so think twice.
- **Import the SDK relatively**: `import { definePlugin } from '../../../sdk/ts';`.

---

## 7. Host functions: using the app's building blocks

Host functions are pieces of the app your plugin may call while it computes. They are pure computation on the data you pass, and they make plugins smaller, faster and consistent with the app. Declare each one under `"host"` in the manifest, then call it through the typed `host` object from the SDK (`host.boolean({ … })`) or, in Rust, `kzb_plugin::host("boolean", &json!({ … }))`. Failures arrive as errors with a code (`host-bad-input`, `host-failed`).

| Function | Use it for |
| --- | --- |
| `boolean` | Union, difference, intersection, xor of closed outlines (result as Bézier curves) |
| `offset` | Growing or shrinking outlines; bands around open paths |
| `fit` | A smooth Bézier path through a list of points |
| `trace` | Outlines of the dark areas of a grayscale image |
| `region` | Fast polygon operations on areas: union, offset, islands, the deepest inner point for a label |
| `slice` | Cross-sections of a 3D model at given heights |
| `nest` | Compact arrangement of parts (much faster than doing it in QuickJS) |
| `check` | The app's design check on your cut lines: double cuts, open paths, thin webs, too-big parts |
| `joints` | Finger joints for box panels, and every joint of the Joint tool on straight or curved edges |
| `hinge` | Living-hinge cut patterns filling an area |
| `context` | Material (thickness, kerf, calibrated play) and work area; declared under `"context"` |
| `fetch` | Data from servers declared under `"network"`, with the user's consent |
| `progress` | Progress for long computations (no declaration needed) |

Inputs, answers and options for each: [Host functions](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#host-functions-progress-cancelling-and-sessions-211-stage-5).

Practical advice:

- **Joints and hinges come from the app.** Do not copy finger-joint or living-hinge code into your plugin; use `host.joints` and `host.hinge`. Pass `v: 2` to `joints` in new plugins: in version 2, `clearance` is the total play of the joint. Store the version you use, so improvements in the app never change your users' saved parts.
- **Pass design-check findings on as issues.** `host.check` returns findings with codes like `check-web`; return them from `validate` with the same code and values. The app already has texts for them, so you need none.
- **Material and work area are defaults, not inputs.** `host.context('material')` can return `null` (a layer without material), and the parts must depend only on the parameters. The good pattern: a "From material" switch whose `onChange` copies thickness, kerf and play into normal fields, and a warning in `validate` when they no longer match. A plugin whose parts have a material thickness keeps it in a parameter named `thickness`, which the 3D view and the assembly check read. See [Material, work area and selection](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#material-work-area-and-selection-386).
- **Network access is the exception.** Declare at most four HTTPS servers under `"network"` with a purpose text and rate; the user must agree before the first request. The first call to `host.fetch` fails with `net-pending` and the app calls your function again once the data is there, so let that error end the call. Tests and `plugin:check` run offline from recorded answers in `net-fixtures.json`. See [Network access](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#network-access-280-stage-9) and the `street-map` plugin.

---

## 8. Richer dialogs

The dialog grows with `dialog.version`. Ask for the lowest version that has what you need; an app that does not know that version refuses the plugin with an update hint.

| Version | Adds |
| --- | --- |
| 1 | Fields, sections, "Advanced", `showIf`, preview, info table, issue list |
| 2 | Lists of rows in a `data` parameter; action buttons with the selection, an image file or the camera image as input |
| 3 | A drawing surface (`draw`/`onSurface`), selectable rows, row buttons, conditional buttons |
| 4 | Images kept with the project (`store`, `selectedImage`) |
| 5 | Steps (tabs), sortable lists, colour columns, region maps for click-to-pick |
| 6 | Surface help as a list |
| 7 | 3D model picker action and optional model input |
| 8 | Text file import and export, app-wide persisted `data` parameters |

Some newer abilities need no version, because older apps simply ignore them: fields and highlights from `draw`, turned or centred texts on the surface.

All dialog state lives in the parameters. Buttons, surface events and questions change parameters only through a `patch`, which the app checks like user input, so undo, saving and formulas keep working.

The reference describes every version in detail: [Dialog](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#dialog-schema-version-1). Good examples are `layered-art` (steps, a kept image, a sortable colour list, a region map), `custom-case` and `house-composer` (large interactive surfaces), and `slicer-3d` (3D models).

---

## 9. Other plugin types: path tools and image filters

A **path tool** (`"type": "pathtool"`) gets the user's selected shapes as paths and returns shapes that replace them, for example adding stencil bridges. An **image filter** (`"type": "imagefilter"`) gets the selected image as grayscale bytes and returns a new image. Both have `params`, `texts`, `icon`, `host` and a version 1 dialog; they have one function, `apply`, with up to 30 s.

An **analyzer** (`"type": "analyzer"`, KizamuBeam 2.9.18 and newer, so set `minApp`) reads objects and reports info rows, issues, an optional table and objects to highlight; the dialog offers Copy and Save as CSV instead of Apply. The manifest adds `accepts` (`paths`, `images`), `imagePixels` and `scopes` (`selection`, `page`, `document`), and may declare the contexts `estimate` and `electricity`. Use `defineAnalyzer` and the `Analyze*` types from the SDK; the full contract is in the app's `docs/plugins.md` ("Analyzers"). Examples: `plugins/parts-list`, `plugins/material-usage`, `plugins/engraving-check`, `plugins/shop-rules`.

A **driver** (`"type": "driver"`, issue #616) connects a controller KizamuBeam doesn't support. It doesn't run in the editor but next to the port, in the app's machine link (also on mobile and through remote control), and it gets no parameters, host functions or network. The manifest's `driver` section names the transports (`serial`, `tcp`, `udp`), the stop sequence (sent by the app itself, never through the plugin), the capabilities, an optional file type and device settings the device dialog shows. The code answers `encodeCommand` (bytes for connect, status, jog, move, home, pause), `decode` (status and position from the reply) and `encodeJob` (a whole job as bytes or packets). The app checks every job against the work area, and a driver that isn't from the signed catalogue runs laser-off until the user unlocks it per device. Start from `templates/driver-typescript` (`defineDriver`) or `templates/driver-rust` (`export_driver!`, `kzb_plugin::driver`), which implement the same made-up text protocol; the full contract and a real example, the Ruida reference driver, are in the app repository: [docs/driver-plugins.md](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/driver-plugins.md) and `plugins/ruida-driver`. Test a driver with `npm run plugin:check` in the main repository, then against the virtual machine or a controller with the laser off. The step-by-step guide for drivers, from the protocol to publishing, is the [driver plugin guide](driver-development.md).

In TypeScript use `definePathTool({ apply })` or `defineImageFilter({ apply })` (both may also have `open` and `close`); problems go into the `issues` of the `apply` answer. In Rust implement `Plugin::apply`. `npm run create` can scaffold a path tool (`--type pathtool`). Details: [Path tools and image filters](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#path-tools-and-image-filters-205-stage-3); example: `plugins/stencil-bridges`.

---

## 10. Rust and WebAssembly

Rust plugins compile to a `cdylib` for `wasm32-unknown-unknown`. The crate `kzb-plugin` in `sdk/rust` implements the ABI, so you only implement a trait:

```rust
use kzb_plugin::{export_plugin, geom, GenResult, Issue, Part, Plugin};

#[derive(serde::Deserialize)]
struct Params { width: f64, height: f64 }

struct Plate;
impl Plugin for Plate {
    type Params = Params;
    fn validate(p: &Params) -> Vec<Issue> {
        if p.width < 10.0 { vec![Issue::error("too-small").on("width").value("min", 10)] } else { vec![] }
    }
    fn generate(p: &Params) -> Result<GenResult, String> {
        Ok(GenResult::new().part(Part::new("plate", vec![geom::rect(p.width, p.height)]).at(0.0, 0.0)))
    }
}
export_plugin!(Plate);
```

Start from `templates/rust` (or `npm run create` with `--template rust`). In `plugin.json`, set `"runtime": "wasm"`, `"code": "@dist/plugin.wasm"` and the build recipe `{ "rust": ".", "out": "dist/plugin.wasm" }`. Keep the release profile of the template (`opt-level = "s"`, `lto`, `panic = "abort"`, `strip`) so the module stays small.

The module may import nothing except `kzb.host_call`, which the SDK uses for host functions and progress. A dependency that pulls in `wasm-bindgen`, `getrandom` or other JavaScript glue will add imports and the app will refuse the plugin with `plugin-imports`. The ABI itself is described under [WebAssembly](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#webassembly-abi-version-1); example: `plugins/hole-plate`.

---

## 11. Testing

Test at three levels. A pull request should say which you ran.

### 1. Build: `npm test`

Builds every plugin and the TypeScript template with `scripts/validate.mjs` and checks categories. CI runs exactly this before publishing, so a failure here blocks the catalogue for everyone.

### 2. Unit tests: `node --test`

Put tests for your geometry in `plugins/<slug>/test/<slug>.test.mjs` and run them with Node's built-in test runner. The usual pattern (see `plugins/rounded-box/test/rounded-box.test.mjs`):

1. Bundle the modules you want to test from `src/` with esbuild into a temporary `.mjs` file and import it.
2. Stub the host functions you use on `globalThis.host` with simple, predictable fakes. The real host functions are tested in the app; you are testing your own logic.
3. Assert on concrete numbers: sizes of parts, positions of slots, play at a given kerf, the issues reported for bad input.

Some tests load the built `dist/` file instead of bundling `src/`, so run `npm run pack -- plugins/<slug>` (or `npm test`) before them. CI does not run these tests yet; run them yourself and report the result in the pull request.

Good things to test: the defaults, the extremes of each parameter, every enum option, each issue code, and every bug you fix (add a regression test with the exact parameters).

### 3. Catalogue check: `npm run plugin:check` (main repository)

The headless runner in the main repository loads your pack exactly as the app does and checks:

- the pack and every manifest field are valid (ids, ranges, text keys, pictures, rules);
- the defaults generate parts without errors;
- every enum option and both values of every switch run without a crash, timeout or invalid output, and every view of a drawing surface draws;
- two runs give identical geometry;
- issue codes, parameter labels and `desc` have English texts.

```bash
cd ../kizamubeam
npm ci                                                        # once
npm run plugin:check ../kizamubeam-plugins/plugins/<slug>     # builds the pack text from the folder
```

Build the code first (`npm run pack -- plugins/<slug>`), since the check reads `dist/`. For interactive dialogs, the main repository's `src/plugins/headless.ts` also offers `runDialog(manifest, steps)`, which replays field changes, button presses and surface events and returns what the dialog would show; see [Headless runner and check](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#headless-runner-and-check).

### 4. In the app, and on a laser

Install the `.kzp` under **Extensions** and use the plugin like a user: open it from the Toolbox, change every field, press every button, look at the 3D view for assemblies, double-click the generated part to edit it, save the project and reopen it. For parts that are meant to fit together, cut a test piece. Say in the pull request whether you did this; untested hardware results are fine as long as they are labelled.

---

## 12. Versioning and compatibility

Users save projects with your parts in them, and they update plugins at their own pace. Three version numbers keep that working.

### Pack `version` (semver)

Bump it in every change that reaches users: code, manifest, texts or pictures. The app only offers an update when it grows, and it keeps the previous version for one rollback.

- **Patch** (`1.0.0` → `1.0.1`): bug fixes, better texts, new translations.
- **Minor** (`1.0.1` → `1.1.0`): new parameters with defaults that keep old results, new options, new features.
- **Major** (`1.1.0` → `2.0.0`): anything that changes what existing parameters produce, or removes something.

### Plugin `version` and `migrate`

The integer `version` of a plugin entry is stored with every part. When a project saved with an older `version` is opened, the app calls `migrate({ params, from })` and uses the parameters it returns. Bump it, and implement `migrate`, when you:

- rename or remove a parameter,
- change a parameter's unit or meaning,
- change or remove enum values,
- change a default in a way that should not affect parts created with the old default (write the old default into migrated parameters).

```ts
migrate({ params, from }) {
  const p = { ...params };
  if (from < 2) { p.clearance = (p.play as number) * 2; delete p.play; }   // v2: total play instead of per side
  return p;
},
```

When the app reads saved parameters, it fills missing keys with `def`, drops unknown keys, clamps numbers into `min`…`max` and replaces enum values it does not know with `def`, all silently. So adding a new parameter does not need a new version, but renaming one or changing enum values without `migrate` quietly resets the user's choice. But if the default changes the geometry of existing parts, add the parameter with a default that reproduces the old behaviour, or migrate old parts to it. Examples: `plugins/jigsaw`, `plugins/box-composer`.

Never change a published `id`; parts would lose their generator.

### `minApp`

Set the pack's `minApp` to the oldest KizamuBeam version that has everything your plugin uses. Older apps then refuse to install it with a clear "needs KizamuBeam X or newer" message, instead of failing in strange ways. Raise it when you start using:

- a higher `dialog.version`,
- a new host function, or a new option or version of one (for example `joints` with `chain`, `hinge`, `bend` in poses),
- new manifest fields the app does not yet ignore safely.

To find the first release that has a feature, look up the commit in the main repository and run `git tag --contains <commit>`, or check its release notes. If in doubt, use the version you tested with. Prerelease versions work too (`2.9.0-rc.3`).

---

## 13. Publishing: from pull request to catalogue

1. **Branch and commit.** Work on a branch, one plugin per pull request. Do not commit `dist/`, `target/` or `.kzp` files (they are ignored); CI builds everything from source.
2. **Open a pull request** against `main` with an English title and description:
   - what the plugin does or what changed, with a screenshot of the dialog (and the 3D view for assemblies);
   - the new pack `version`, `minApp`, and whether the plugin `version` and `migrate` changed;
   - the commands you ran and their results (`npm test`, `node --test …`, `plugin:check`), what you tried in the app, and whether anything was cut on a laser;
   - if the PR depends on another PR (for example a host function in the main repository), start the description with `Depends on #N — merge after it.` and keep it a draft until that is merged.
3. **Review.** A maintainer reviews and merges. Plugins run on users' machines, so expect questions about dependencies, network access and determinism.
4. **Catalogue.** On every push to `main` that touches `plugins/`, `sdk/` or `scripts/`, the workflow `.github/workflows/pages.yml` builds every plugin, runs `npm test`, builds `catalog.json` with `scripts/build-catalog.mjs`, signs it with the project's key and publishes it to GitHub Pages at `https://kizamubeam.github.io/kizamubeam-plugins/catalog.json`. The app reads this catalogue alongside the ones from the main repository, `kizamubeam-packs` and `kizamubeam-devices`, checks the signature and each pack's SHA-256, and shows updates in the Extensions window.

The catalogue entry is derived from your manifest: name, description, author, version, `minApp`, runtimes, code size, declared network servers, categories and pictures, plus a link to your source folder. Users see all of that before installing.

You can also share a `.kzp` file directly; users install it from file under Extensions, with a warning because it is not from the signed catalogue.

---

## 14. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| The pack is refused on install | A manifest rule: an id with uppercase letters, a text key with `/` or spaces (often an enum option), a number beyond ±100 000, `network` without `fetch` in `host`, a picture of the wrong size. `plugin:check` names the field. |
| "Needs a newer KizamuBeam" | `minApp`, `dialog.version` or `api` is newer than the installed app. |
| `host-not-allowed` | The code calls a host function the manifest does not list under `host`. |
| `host-bad-input` | Wrong input to a host function, an unknown option, an unknown version (`v`) of `joints`/`hinge`, or `context` asking for something not declared. |
| `plugin-bad-output` | The answer breaks the contract: `NaN` or `Infinity`, duplicate part keys, too many nodes, coordinates out of range, wrong types. |
| `plugin-timeout` | Too slow. Move heavy loops to host functions (`nest`, `boolean`, `region`), reduce node counts, cache in `open`. |
| `plugin-imports` (Rust) | A dependency added WebAssembly imports. Remove `wasm-bindgen`-style crates. |
| `plugin-no-function` | The app called an optional function your plugin does not have; harmless for optional ones, a bug for `validate`/`generate`. |
| Raw codes like `ring-too-large` in the dialog | A missing text in `texts.en` (or a typo in the key). |
| `plugin:check` reports different geometry on the second run | Randomness or iteration order leaks into the result. Use `random(seed)`. |
| Parts change after updating the plugin | Geometry changed for unchanged parameters. Restore the old behaviour for old parameters, or migrate them. |

The full list of error codes is in the reference under [Calls](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md#calls).

---

## 15. Examples to learn from

| Plugin | Shows |
| --- | --- |
| `templates/typescript`, `ruler`, `game-board` | Simple single-part and multi-part generators |
| `hole-plate` | A Rust/WebAssembly plugin |
| `jigsaw` | Seeded randomness, many shapes, `migrate` |
| `rounded-box`, `contour-box` | `host.hinge`, `host.joints`, bent parts in 3D (`bend`), unit tests with stubbed host functions |
| `box-composer`, `box-composer-advanced`, `flex-book-box` | Joints with `v: 2`, material context, design check, page groups |
| `layered-art` | Steps, a kept image, sortable colour list, region map, `trace` |
| `custom-case`, `house-composer`, `labyrinth` | Large interactive drawing surfaces |
| `slicer-3d` | 3D models as resources, `slice`, model picker (dialog 7) |
| `street-map` | Network access with recorded test answers |
| `stencil-bridges` | A path tool |

Questions are welcome on [Discord](https://discord.gg/SSr8VHh7EJ) and in the [issues](https://github.com/KizamuBeam/kizamubeam-plugins/issues).
