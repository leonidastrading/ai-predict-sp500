// Model versions and the session each one went live, so past days are scored with the model that was live then.
// When the model is retrained: copy the current model.json to models/model-<its live-from date>.json, point that
// entry at the copy (with its own import line below), save the new
// model.json, and add a new entry with the first session it is live for. Models are imported (not read from
// disk) so Vercel bundles them with every function that uses this file.
import m20261208 from '../models/model-2026-12-08.json' with { type: 'json' };
import m20261214 from '../model.json' with { type: 'json' };

export const VERSIONS = [
  { from: '2026-12-08', name: 'v3 (position-based high/low split)', model: m20261208 },
  { from: '2026-12-14', name: 'v4 (adds recent returns and the drop from the 22-day high)', model: m20261214 },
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
