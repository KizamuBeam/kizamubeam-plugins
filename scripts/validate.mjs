#!/usr/bin/env node
// Validates all plugin folders under plugins/ (and the templates typescript, driver-typescript and driver-rust) by
// building them with plugin-pack.mjs.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// fileURLToPath, not .pathname: on Windows .pathname gives /E:/… and no plugin folder is found
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const packScript = join(root, 'scripts', 'plugin-pack.mjs');
const CATEGORY_RE = /^[a-z][a-z0-9-]{1,31}$/;
const RESERVED_CATEGORIES = new Set(['all', 'fav', 'recent', 'pack']);

function checkManifest(dir) {
  const raw = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
  for (const p of raw.plugins ?? []) {
    if (p.category !== undefined) {
      if (typeof p.category !== 'string' || !CATEGORY_RE.test(p.category) || RESERVED_CATEGORIES.has(p.category)) {
        throw new Error(`${dir}/plugin.json (${p.id}): invalid category "${p.category}"`);
      }
    }
    if (p.categoryIcon !== undefined) {
      if (typeof p.categoryIcon !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(p.categoryIcon)) {
        throw new Error(`${dir}/plugin.json (${p.id}): invalid categoryIcon "${p.categoryIcon}"`);
      }
    }
  }
}

function checkDir(dir, cleanupDist = false) {
  console.log(`Checking plugin: ${dir}`);
  checkManifest(dir);
  execFileSync(process.execPath, [packScript, '--build', dir], { stdio: 'inherit' });
  if (cleanupDist) rmSync(join(dir, 'dist'), { recursive: true, force: true });
}

// Verify the starter templates build cleanly: the TypeScript generator and both driver templates
for (const name of ['typescript', 'driver-typescript', 'driver-rust']) {
  const dir = join(root, 'templates', name);
  if (existsSync(join(dir, 'plugin.json'))) checkDir(dir, true);
}

// Build and validate every plugin in plugins/
const pluginsDir = join(root, 'plugins');
let count = 0;
if (existsSync(pluginsDir)) {
  for (const name of readdirSync(pluginsDir).sort()) {
    const p = join(pluginsDir, name);
    if (!statSync(p).isDirectory()) continue;
    if (!existsSync(join(p, 'plugin.json'))) {
      throw new Error(`plugins/${name} is missing plugin.json`);
    }
    checkDir(p, false);
    count++;
  }
}

console.log(`Validated ${count} plugin(s) + starter templates.`);
