import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

export const MODES = ['off', 'writes', 'reads', 'all'] as const;
export type Mode = typeof MODES[number];
/** When each file was last touched, by absolute path, in ms. */
export type Times = Record<string, number>;
/** How many files of a group to show; false for no limit. */
export type Limit = number | false;
export type Settings = {
  mode: Mode; trackedLimit: Limit; pinnedLimit: Limit; separatorsBetweenGroups: boolean;
};
/** A session's files, the lines pins are at (of those pinned at one), and the settings changed in
 * it (the config's otherwise). */
export type State = { settings: Partial<Settings>; reads: Times; writes: Times; pins: Times; lines: Record<string, number> };
export type Entry = { path: string; time: number; line?: number };

// Kept per set, the most recent: as many as the highest limit shows, so that files gone or a
// higher limit leave others to show.
export const KEEP = 100;

export const empty = (): State => ({ settings: {}, reads: {}, writes: {}, pins: {}, lines: {} });

export const byRecency = (times: Times): Entry[] => Object.entries(times)
  .map(([path, time]) => ({ path, time }))
  .sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));

/** The files `mode` tracks, newest first: a file read and written once, at its latest touch. */
export function tracked(state: State, mode: Mode): Entry[] {
  if (mode === 'off') return [];
  const times: Times = mode === 'writes' ? {} : { ...state.reads };
  if (mode !== 'reads') for (const [path, time] of Object.entries(state.writes)) times[path] = Math.max(times[path] ?? 0, time);
  return byRecency(times);
}

let last = 0;
/** Now, in ms, but always after the last: touches in one ms keep their order. */
export const stamp = () => (last = Math.max(Date.now(), last + 1));
/** Stamps from now on after every time in `state`: restored ones may be ahead of this clock. */
export function after(state: State) {
  for (const times of sets(state)) for (const time of Object.values(times)) last = Math.max(last, time);
}

/** Touch `path` now; the oldest past KEEP go. Those that went, by path. */
export function touch(times: Times, path: string, time = stamp()) {
  times[path] = time;
  const gone = Object.keys(times).length > KEEP ? byRecency(times).slice(KEEP).map(entry => entry.path) : [];
  for (const old of gone) delete times[old];
  return gone;
}

/** Pin `path` now, at `line` or none; a pin that went past KEEP takes its line along. */
export function pin(state: State, path: string, line?: number) {
  for (const old of touch(state.pins, path)) delete state.lines[old];
  if (line) state.lines[path] = line;
  else delete state.lines[path];
}

/** The pins, newest first, each with its line, if it has one. */
export const pinned = (state: State): Entry[] =>
  byRecency(state.pins).map(entry => entry.path in state.lines ? { ...entry, line: state.lines[entry.path] } : entry);

const sets = (state: State) => [state.reads, state.writes, state.pins];
export const paths = (state: State) => new Set(sets(state).flatMap(Object.keys));

export function forget(state: State, gone: Iterable<string>) {
  for (const path of gone) {
    for (const times of sets(state)) delete times[path];
    delete state.lines[path];
  }
}

/** Whether harpoon's list can hold `path`: its menu shows each item on one line, and fails on a newline,
 * leaving an empty menu that closing saves over the user's list. */
export const listable = (path: string) => !path.includes('\n');

/** `path` (absolute) as the disk spells it, on one that ignores case, so that one file has one
 * spelling: each name as the disk resolves it, not by our own folding of case, which differs from
 * the disk's. Links are kept, not followed; as given if not there. */
export function cased(path: string) {
  try { if (realpathSync.native(path) === path) return path; } catch { return path; }
  let out = '/';
  for (const name of path.split('/').filter(Boolean)) out = join(out, spelled(out, name));
  return out;
}

// A name in `dir` as the disk spells it: a link's as the entry that is it, anything else's as its
// real path ends. Only a link's directory is read.
function spelled(dir: string, name: string) {
  try {
    const path = join(dir, name), stat = lstatSync(path);
    if (!stat.isSymbolicLink()) return basename(realpathSync.native(path));
    const entries = readdirSync(dir);
    if (entries.includes(name)) return name;
    return entries.find(entry => {
      const other = lstatSync(join(dir, entry), { throwIfNoEntry: false });
      return other?.ino === stat.ino && other.dev === stat.dev;
    }) ?? name;
  } catch { return name; }
}

/** Whether `path` is a file. */
export function isFile(path: string) {
  try { return statSync(path).isFile(); } catch { return false; }
}
