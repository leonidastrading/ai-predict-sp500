// Model versions and the session each one went live, so past days are scored with the model that was live then.
// When the model is retrained: copy the current model.json to models/model-<its live-from date>.json, point that
// entry's file at the copy (with its own static readFileSync line below, so Vercel bundles it), save the new
// model.json, and add a new entry with the first session it is live for.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const load = (f) => JSON.parse(readFileSync(join(process.cwd(), f), 'utf8'));

export const VERSIONS = [
  { from: '2026-12-08', name: 'v3 (position-based high/low split)', model: load('model.json') },
];

export const LIVE_FROM = VERSIONS[0].from;
export const CURRENT = VERSIONS[VERSIONS.length - 1].model;

// Model for a session date. Days before the first live version are replays with the earliest model,
// whose training data runs to 4 Dec 2026, so those days are in-sample.
export function modelFor(date) {
  let v = VERSIONS[0];
  for (const x of VERSIONS) if (date >= x.from) v = x;
  return { model: v.model, version: v.name, live: date >= LIVE_FROM };
}
