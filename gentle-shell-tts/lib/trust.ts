/**
 * Filesystem trust rules for the paths this extension later executes.
 *
 * A directory another local account can write to is not a safe place to run a
 * binary from or to look a socket up in: either one can be traded for code
 * running as the user. The audio and the installer paths therefore share one
 * rule, and the `lstat` function is always injected so tests never probe a real
 * filesystem.
 *
 * The rule judges an entry by itself, never through a symlink: a virtualenv is
 * `bin/python -> python3 -> /usr/bin/python3`, and the system interpreter belongs
 * to root. Following the link refuses every real virtualenv; judging the entry
 * refuses exactly what a local attacker could plant.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { userInfo } from "node:os";

/** The filesystem facts an ownership check needs, as `lstat` reports them. */
export type StatLike = {
  uid: number;
  mode: number;
  isDirectory(): boolean;
  isSocket(): boolean;
  /** Absent on a hand-built fact, present on every real `lstat` result. */
  isSymbolicLink?(): boolean;
};

export type StatFn = (path: string) => StatLike | null;

/** The entry itself, never what a symlink points at. */
export function statReal(path: string): StatLike | null {
  try {
    return lstatSync(path);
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

/** POSIX file-type bits, so a link is recognised even without the method. */
const MODE_TYPE_MASK = 0o170000;
const MODE_LINK = 0o120000;
/** The permission word POSIX fixes for every symlink, which carries no meaning. */
const MODE_LINK_BITS = 0o777;

/** True when the entry is a symbolic link rather than the file it names. */
function isLinkEntry(facts: StatLike): boolean {
  if (facts.isSymbolicLink?.() === true) return true;
  return (facts.mode & MODE_TYPE_MASK) === MODE_LINK;
}

/**
 * True when another account may write the entry.
 *
 * A symlink is always reported as `lrwxrwxrwx`, so those bits say nothing about
 * who may replace it: its private parent directory decides that instead. Any
 * other recorded mode is a real permission word.
 */
function writableByOthers(facts: StatLike): boolean {
  if (isLinkEntry(facts) && (facts.mode & MODE_LINK_BITS) === MODE_LINK_BITS) return false;
  return (facts.mode & 0o022) !== 0;
}

/** A directory is private when we own it, it is real, and nobody else can write it. */
export function isPrivateDirectory(path: string, uid: number, stat: StatFn): boolean {
  const facts = stat(path);
  if (facts === null || !facts.isDirectory()) return false;
  // A linked directory is somebody else's directory, whatever it points at.
  if (isLinkEntry(facts)) return false;
  if (facts.uid !== uid) return false;
  return !writableByOthers(facts);
}

/** A file we may execute: the entry itself is ours and writable only by us. */
export function isPrivateFile(path: string, uid: number, stat: StatFn): boolean {
  const facts = stat(path);
  if (facts === null || facts.isDirectory()) return false;
  if (facts.uid !== uid) return false;
  return !writableByOthers(facts);
}

/**
 * Read at most `maxBytes` from a regular file.
 *
 * The open never blocks and the descriptor must be a regular file, so a FIFO or
 * a device planted at the path cannot stall the caller, and anything larger than
 * the bound throws instead of being consumed.
 */
export function readBoundedFile(path: string, maxBytes: number): string {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error(`${path} is not a regular file`);
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytes > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    return buffer.toString("utf8", 0, bytes);
  } finally {
    closeSync(descriptor);
  }
}
