import { spawnSync } from "node:child_process";

/**
 * Kill a process and everything it started. Agents spawn shells, test runners and dev servers;
 * killing only the direct child would leave those running.
 */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  // Listed before anything is signalled: once a parent dies its children belong to init, and are lost.
  const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "";
  for (const target of [pid, ...descendants(table, pid)]) {
    try {
      process.kill(target, "SIGTERM");
    } catch (err) {
      // ESRCH: already gone, which is what we wanted. A descendant we may not signal (EPERM, e.g.
      // one started with sudo) must not keep the rest of the tree alive.
      if (target === pid && (err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  }
}

/** Every process below `pid` at any depth, parents first, from `ps` lines of "pid ppid". */
export function descendants(table: string, pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!child || parent === undefined) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const below = children.get(next) ?? [];
    found.push(...below);
    queue.push(...below);
  }
  return found;
}

/** Whether a process with this pid is still running. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
