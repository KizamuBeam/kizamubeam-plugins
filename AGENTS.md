# AGENTS.md — building KizamuBeam plugins

These instructions are for AI coding agents working in this repository. Human contributors: the same rules, explained at length, are in the [plugin developer guide](docs/plugin-development.md).

**Primary objective:** ship plugins that load in the app on the first try, give the same geometry for the same parameters, and never break projects saved with an earlier version.

## Sources of truth

Read in this order, and do not re-derive what they already say:

1. This file.
2. [docs/plugin-development.md](docs/plugin-development.md): workflow, manifest walkthrough, testing, versioning, publishing.
   For driver plugins (`"type": "driver"`) also [docs/driver-development.md](docs/driver-development.md) and the contract in the main repository's [`docs/driver-plugins.md`](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/driver-plugins.md).
3. The API reference in the main repository: [`docs/plugins.md`](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/plugins.md) (manifest fields, dialog schema versions, calls, host functions, limits, error codes) and [`docs/packs.md`](https://github.com/KizamuBeam/kizamubeam/blob/main/docs/packs.md) (pack format).
4. The app's checks, which decide whether a pack loads: `src/plugins/manifest.ts`, `src/plugins/contract.ts` and `src/packs.ts` in [KizamuBeam/kizamubeam](https://github.com/KizamuBeam/kizamubeam).
5. The SDKs here (`sdk/ts/index.ts`, `sdk/rust/src/lib.rs`) and a similar existing plugin in `plugins/`.

If the reference and the app's code disagree, the code wins; mention the mismatch in the PR.

## The model in one paragraph

A plugin is pure computation. It runs in its own Web Worker, either as JavaScript inside QuickJS (WebAssembly) or as a WebAssembly module (Rust). It gets JSON in (parameters, sometimes a selection, an image, a 3D model or a surface event) and gives JSON out (parts with sub-paths in mm, issues, info rows, dialog patches). It has **no** access to the DOM, files, the editor, Tauri, the clock as an input, or the network. Everything else comes from the app through **host functions** the manifest names (`host.boolean`, `host.offset`, `host.joints`, `host.hinge`, `host.nest`, `host.check`, `host.fetch`, …). The app draws the dialog from the manifest; a plugin never ships HTML, CSS or UI code.

## Repository layout

| Path | What it is |
| --- | --- |
| `plugins/<slug>/plugin.json` | Pack manifest with one or more plugin entries and a `build` recipe |
| `plugins/<slug>/src/` | Source (`index.ts` for JS plugins, `lib.rs` + `Cargo.toml` at the plugin root for Rust) |
| `plugins/<slug>/test/*.test.mjs` | Node tests (`node --test`) |
| `plugins/<slug>/icon.png`, `preview.png` | Optional pictures, referenced as `"@icon.png"` |
| `plugins/<slug>/README.md` | Optional, for plugins with formats or workflows users must know |
| `sdk/ts/`, `sdk/rust/` | SDK copies; the main repository's `plugins/sdk/` is the master |
| `templates/typescript/`, `templates/rust/` | Starter templates (checked by `npm test`) |
| `templates/driver-typescript/`, `templates/driver-rust/` | Driver plugin templates (#616, checked by `npm test`) |
| `scripts/` | `create-plugin.mjs`, `plugin-pack.mjs`, `validate.mjs`, `build-catalog.mjs` |
| `.github/workflows/pages.yml` | On push to `main`: builds every plugin and publishes the signed catalogue |

`dist/`, `target/` and `*.kzp` are build output and are git-ignored. Never commit them.

## Commands

```bash
npm install                                   # esbuild + TypeScript
npm run create                                # scaffold a plugin (interactive; --yes and flags for scripts)
npm run pack -- plugins/<slug>                # build code and write plugins/<slug>/dist/<pack id>.kzp
node --test plugins/<slug>/test/*.test.mjs    # the plugin's own tests (pack first: some read dist/; CI does not run them)
npm test                                      # build every plugin and the TS template (what CI runs)
```

The catalogue check (defaults generate, every enum option and switch runs, two runs give identical geometry, English texts exist) lives in the main repository. Run it from a checkout of KizamuBeam next to this one:

```bash
cd ../kizamubeam && npm ci && npm run plugin:check ../kizamubeam-plugins/plugins/<slug>
```

Rust plugins need `rustup target add wasm32-unknown-unknown`.

## Hard rules

**Manifest**
- Pack: `"format": "kizamubeam-pack"`, `"formatVersion": 2`, semver `version`. Pack `id` is reverse-domain with at least one dot. Official plugins in this repository use `org.kizamubeam.<slug>`; outside contributors use their own namespace (for example `io.github.<user>.<slug>`). The plugin entry's `id` normally equals the pack id.
- `api: 1`. `type` is `generator`, `pathtool`, `imagefilter` or `analyzer` (read-only report, app 2.9.18+: set `minApp`); generators also need `kind` (`part` = exactly one part, `assembly` = any number).
- Every key in `texts` matches `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$`. Enum option values become text keys `<param>.<option>`, so options like `"3/4"` or `"a b"` are refused. Use `["value", "text key"]` pairs when the value cannot be a key.
- `texts.en` is required and must cover `name`, every parameter label, every issue and info code the plugin can emit, and `part.<key>` for assembly parts. Add `de` too; `it` is welcome. Plugins never build user-facing sentences in code: they return codes with `values`.
- List every host function the code calls under `"host"`; a missing one fails at runtime with `host-not-allowed`. `progress` needs no entry. `context` is declared under `"context"`, not `"host"`.
- Numbers (parameter `min`/`max`/`def`, coordinates) stay within ±100 000 (`LIMITS.range`).
- Set `"dialog": { "version": N }` to the lowest schema that has everything the plugin uses (lists/actions = 2, surface = 3, `store`/`selectedImage` = 4, steps/sortable/colour/regions = 5, help list = 6, 3D-model action = 7, text files/persist = 8).
- Set pack `minApp` whenever the plugin uses anything newer than the oldest app it would otherwise install on: a dialog version, a host function, a new option of a host function, `bend` in poses, `iconImage`, etc. Find the first release with the feature by its commit in the main repo (`git tag --contains <sha>`). If unsure, use the app version you tested with.
- Keep `"icon"` (an app icon name) as a fallback even when shipping `"iconImage"`.
- Set `"category"` (built-in `mech`, `box`, `model3d`, `cad`, `join`, `arrange`, `text`, `image`, `laser`, `decor`, `games`, `signs`, `measure`, or a custom id with `category.label` texts).

**Code**
- Deterministic: same parameters (and same host answers) → byte-identical result. No `Math.random()`, `Date.now()` or iteration over unordered sources in geometry; use a `seed` parameter and `random(seed)` from the SDK.
- Parameters are the only source of truth for geometry. `host.context()` (material, work area) may fill defaults via `onChange` or produce warnings, never hidden geometry input.
- Coordinates are mm, y points down. Sub-paths are `{ closed, nodes: [{ x, y, cin?, cout?, smooth? }] }` with absolute Bézier handles. Each part has a unique `key` and an `at` position.
- Report problems through `validate` issues (`{ key?, level, code, values? }`); errors disable OK. Throwing `new Error('code')` is for unexpected failures, not for invalid input.
- Respect the time limits (generate 30 s, validate 10 s, view/onChange 2 s, onSurface 5 s, migrate 2 s). Prefer host functions (`nest`, `boolean`, `region`, `slice`) over hand-written heavy loops; QuickJS is 10–20× slower than native.
- Import the SDK relatively (`../../../sdk/ts`). A JS plugin is bundled by esbuild into one IIFE: no Node or browser APIs, no top-level `await`, no runtime imports.
- Use host functions instead of copying app geometry: joints (`host.joints`, pass `v: 2` in new plugins), living hinges (`host.hinge`), design checks (`host.check`).

**Compatibility (do not break saved projects)**
- Saved parts store the plugin id, its integer `version` and the parameters. Never rename or remove a parameter key, change its unit, or change what an existing enum value means without bumping the plugin entry's `version` and implementing `migrate({ params, from })`.
- A change that alters geometry for unchanged parameters is a behaviour change: say so in the PR, and guard it behind a new parameter or a versioned option when existing users rely on the old shape.
- Bump the pack `version` (semver) in every PR that changes a plugin's code, manifest or pictures; the app only offers an update when the version grows. Bug fix = patch, new parameter or feature = minor, removal or reinterpretation = major.
- Never change a published pack or plugin `id`.

**Repository**
- Do not edit `sdk/` here except to mirror the main repository's `plugins/sdk/` (state the source commit in the PR). Do not edit another plugin's folder in a PR about your plugin.
- Do not touch `scripts/build-catalog.mjs`, `pages.yml` or signing unless the task is about publishing. Never add keys, secrets or `PACKS_SIGNING_KEY` anywhere.
- No new npm or Cargo dependencies without a reason in the PR; every plugin dependency ends up bundled into the pack and runs on users' machines. Licences must be GPL-3.0-compatible.
- Code comments, commit messages, PR titles and descriptions are in English.

## Definition of done

1. `npm run pack -- plugins/<slug>` succeeds, and `npm test` passes.
2. `node --test plugins/<slug>/test/*.test.mjs` passes (new or changed geometry has tests with concrete dimensions; stub host functions as `plugins/rounded-box/test` does).
3. `npm run plugin:check` from the main repository passes for the plugin.
4. Pack `version` bumped, `minApp` correct, `texts.en`/`texts.de` complete.
5. The PR states which of these you ran and their results. Say plainly what was not tested, especially "not installed and tried in the app" and "not cut on a laser"; never claim a laser test you did not do.

## Pull requests

- One plugin (or one SDK sync) per PR, on its own branch; the PR title is a plain English sentence such as `Add plugin "Coaster generator"` or `Rounded box 0.2.1: fix lid slot width at kerf 0`, without ordering prefixes like `[1/2]`.
- For a PR that needs another PR first, start the description with `Depends on #N — merge after it.` and keep it a draft until that one is merged.
- Describe the user-visible effect, compatibility (new `version`/`migrate`, `minApp`), the commands run and their results, and screenshots of the dialog or 3D view for new plugins. Disclose substantial AI assistance.
- A maintainer reviews and merges; the catalogue is rebuilt automatically on merge to `main`. Do not create tags or releases.

## Context economy

- Start from the closest existing plugin and copy its structure: `templates/*` for simple parts, `rounded-box` for host functions and tests, `layered-art` or `custom-case` for big dialogs, `street-map` for network access, `stencil-bridges` for path tools, `hole-plate` for Rust.
- `grep` the API reference for the feature you need instead of reading it whole; do not open `dist/`, `node_modules/`, `target/` or lockfiles.
- Ask when a requirement is unclear rather than guessing at units, defaults or compatibility.
