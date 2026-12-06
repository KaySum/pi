import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

export const MODES = ['off', 'writes', 'reads', 'all'] as const;
export type Mode = typeof MODES[number];
/** When each file was last touched, by absolute path, in ms. */
export type Times = Record<string, number>;
/** How many files of a group to show; false for no limit. */
export type Limit = number | false;
export type Settings = {
  mode: Mode; trackedLimit: Limit; pinnedLimit: Limit; gapsBetweenGroups: boolean;
};
/** A session's files, the lines pins are at (of those pinned at one), and the settings changed in
 * it (the config's otherwise). */
export type State = { settings: Partial<Settings>; reads: Times; writes: Times; pins: Times; lines: Record<string, number> };
export type Entry = { path: string; time: number; line?: number };
type Id = { dev: number; ino: number };

// Kept per set: more than any list shows, so that files gone or a higher limit leave others to show.
const KEEP = 200;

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

export function touch(times: Times, path: string, time = stamp()) {
  times[path] = time;
  const paths = Object.keys(times);
  if (paths.length > KEEP) for (const { path } of byRecency(times).slice(KEEP)) delete times[path];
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

export function rename(state: State, from: string, to: string) {
  for (const times of sets(state)) {
    if (!(from in times)) continue;
    times[to] = Math.max(times[to] ?? 0, times[from]);
    delete times[from];
  }
  if (from in state.lines) {
    state.lines[to] = state.lines[from];
    delete state.lines[from];
  }
}

/** A file's identity, if it is one. */
export function fileId(path: string): Id | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { dev: stat.dev, ino: stat.ino } : undefined;
  } catch { return undefined; }
}
const exists = (path: string) => { try { statSync(path); return true; } catch { return false; } };

/**
 * Where each file of `missing` went, as far as `command` (a shell command run in `cwd`) tells:
 * one of the paths it names, as the file's new name or the folder it went into, or the same for
 * a folder above it that went too; found there by its identity in `known`, so that no file is
 * mistaken for another. Those not found are left out.
 */
export function moves(missing: string[], command: string, cwd: string, known: Map<string, Id>) {
  const words = [...new Set(command.split(/[\s;&|()<>]+/)
    .map(word => word.replace(/^['"]|['"]$/g, '').replace(/^~(?=\/|$)/, homedir()))
    .filter(Boolean).map(word => resolve(cwd, word)))];
  const found = new Map<string, string>();
  for (const path of missing) {
    const was = known.get(path);
    if (!was) continue;
    search: for (let gone = path; gone !== dirname(gone) && !exists(gone); gone = dirname(gone)) {
      const rest = relative(gone, path);
      for (const word of words) {
        for (const to of [join(word, rest), join(word, basename(gone), rest)]) {
          const now = fileId(to);
          if (now?.dev === was.dev && now.ino === was.ino) {
            found.set(path, to);
            break search;
          }
        }
      }
    }
  }
  return found;
}
