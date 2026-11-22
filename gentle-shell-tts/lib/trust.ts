/**
 * Filesystem trust rules for the paths this extension later executes.
 *
 * A directory another local account can write to is not a safe place to run a
 * binary from or to look a socket up in: either one can be traded for code
 * running as the user. The audio and the installer paths therefore share one
 * rule, and the `stat` function is always injected so tests never probe a real
 * filesystem.
 */
import { statSync } from "node:fs";
import { userInfo } from "node:os";

/** The filesystem facts an ownership check needs. */
export type StatLike = {
  uid: number;
  mode: number;
  isDirectory(): boolean;
  isSocket(): boolean;
};

export type StatFn = (path: string) => StatLike | null;

export function statReal(path: string): StatLike | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** The account this process runs as, used for every ownership check. */
export function currentUid(): number {
  try {
    return userInfo().uid;
  } catch {
    return typeof process.getuid === "function" ? process.getuid() : 1000;
  }
}

/** A directory is private when we own it and no other account can write it. */
export function isPrivateDirectory(path: string, uid: number, stat: StatFn): boolean {
  const facts = stat(path);
  if (facts === null || !facts.isDirectory()) return false;
  if (facts.uid !== uid) return false;
  return (facts.mode & 0o022) === 0;
}

/** A file we may execute: a real file, ours, and writable only by us. */
export function isPrivateFile(path: string, uid: number, stat: StatFn): boolean {
  const facts = stat(path);
  if (facts === null || facts.isDirectory()) return false;
  if (facts.uid !== uid) return false;
  return (facts.mode & 0o022) === 0;
}
