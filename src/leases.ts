import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { routeFor } from "./core";
import { addEvent, db, getTunnel, getTunnelByName, type Tunnel } from "./db";
import { HOME, logPath } from "./paths";
import { killPid, lastLogError, pidAlive, SSH_OPTIONS, sshPidsWith } from "./ssh";
import { tsState } from "./tailscale";

/**
 * A lease is a private, short-lived way through an existing tunnel definition, for one agent
 * or script. It listens on a unix socket in a 0700 directory, so no port is opened and other
 * users can't reach it. Its own `tnl __hold` process ends it: at the time limit, on
 * `tnl release`, when `--pid` exits or when ssh does. It does not need the supervisor.
 */
export interface Lease {
  id: string;
  tunnel: string;
  who: string;
  why: string | null;
  watch_pid: number | null;
  pid: number | null;
  created_at: number;
  expires_at: number;
  ended_at: number | null;
  end_reason: string | null;
}

export const DEFAULT_TTL_MS = 15 * 60_000;
export const MAX_TTL_MS = 8 * 3_600_000;
const OPEN_TIMEOUT_MS = 20_000;
const KEEP = 1000;
const DIR = join(HOME, "l");

db.exec(`
  CREATE TABLE IF NOT EXISTS leases (
    id         TEXT PRIMARY KEY,
    tunnel     TEXT NOT NULL,
    who        TEXT NOT NULL,
    why        TEXT,
    watch_pid  INTEGER,
    pid        INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ended_at   INTEGER,
    end_reason TEXT
  );
`);

export const leaseDir = (id: string) => join(DIR, id);
/** Named the way Postgres clients look for it, so `psql -h <dir> -p <port>` just works. */
export const leaseSocket = (id: string, port: number) => join(leaseDir(id), `.s.PGSQL.${port}`);

const getLease = (id: string) => db.query<Lease, [string]>("SELECT * FROM leases WHERE id = ?").get(id);

export function parseTtl(text: string): number {
  const m = text.match(/^(\d+)(s|m|h)$/);
  const ms = m ? Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"] : 0;
  if (!ms || ms > MAX_TTL_MS) throw new Error("time must look like 90s, 15m or 2h, at most 8h");
  return ms;
}

function end(id: string, reason: string) {
  const done = db.query("UPDATE leases SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL").run(Date.now(), reason, id);
  rmSync(leaseDir(id), { recursive: true, force: true });
  if (!done.changes) return;
  const lease = getLease(id)!;
  const tunnel = getTunnelByName(lease.tunnel);
  if (tunnel) addEvent(tunnel.id, "lease", `${id} of ${lease.who} ended: ${reason}`);
}

/** Closes leases whose holder died without cleaning up (kill -9, reboot), and the ssh it left behind. */
export async function sweepLeases() {
  const open = db.query<Lease, []>("SELECT * FROM leases WHERE ended_at IS NULL").all();
  for (const l of open) {
    const gone = l.pid ? !pidAlive(l.pid) : Date.now() - l.created_at > OPEN_TIMEOUT_MS;
    if (!gone && Date.now() < l.expires_at + 10_000) continue;
    for (const pid of await sshPidsWith(leaseDir(l.id))) await killPid(pid);
    end(l.id, "holder was gone");
  }
}

export async function listLeases(all = false): Promise<Lease[]> {
  await sweepLeases();
  return db
    .query<Lease, []>(`SELECT * FROM leases ${all ? "" : "WHERE ended_at IS NULL"} ORDER BY created_at DESC LIMIT 100`)
    .all();
}

export interface Ask {
  who: string;
  why?: string;
  ttlMs?: number;
  watchPid?: number;
}

/** `self` is how to run this program again; the holder outlives the caller. */
export async function openLease(t: Tunnel, ask: Ask, self: string[]) {
  if (!ask.who.trim()) throw new Error("say who it is for: --for <agent or session>");
  if (ask.watchPid && !pidAlive(ask.watchPid)) throw new Error(`process ${ask.watchPid} is not running`);
  if (!routeFor(t, await tsState())) throw new Error(`tailnet ${t.tailnet} is not the active account`);
  await sweepLeases();
  const id = crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  const expires = now + (ask.ttlMs ?? DEFAULT_TTL_MS);
  db.query("INSERT INTO leases (id, tunnel, who, why, watch_pid, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id, t.name, ask.who.trim(), ask.why?.trim() || null, ask.watchPid ?? null, now, expires,
  );
  db.query("DELETE FROM leases WHERE ended_at IS NOT NULL AND id NOT IN (SELECT id FROM leases ORDER BY created_at DESC LIMIT ?)").run(KEEP);
  addEvent(t.id, "lease", `${id} for ${ask.who.trim()}${ask.why ? `: ${ask.why.trim()}` : ""}`);

  const fd = openSync(logPath(t.name), "a");
  try {
    Bun.spawn([...self, "__hold", id], { stdin: "ignore", stdout: fd, stderr: fd, detached: true }).unref();
  } finally {
    closeSync(fd);
  }
  const socket = leaseSocket(id, t.remote_port);
  while (!existsSync(socket)) {
    const lease = getLease(id)!;
    if (lease.ended_at) throw new Error(lease.end_reason ?? "the tunnel did not open");
    if (Date.now() - now > OPEN_TIMEOUT_MS) {
      await releaseLease(id, "did not open in time");
      throw new Error("the tunnel did not open in time");
    }
    await Bun.sleep(50);
  }
  return { id, tunnel: t.name, who: ask.who.trim(), socket, dir: leaseDir(id), port: t.remote_port, expires_at: expires };
}

/** Body of the detached holder process. */
export async function holdLease(id: string) {
  const lease = getLease(id);
  const t = lease && getTunnelByName(lease.tunnel);
  if (!lease || lease.ended_at || !t) return;
  const route = routeFor(t, await tsState());
  if (!route) return end(id, `tailnet ${t.tailnet} is not the active account`);
  db.query("UPDATE leases SET pid = ? WHERE id = ?").run(process.pid, id);
  mkdirSync(leaseDir(id), { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);

  const args = [...SSH_OPTIONS, "-o", "StreamLocalBindMask=0177", "-L", `${leaseSocket(id, t.remote_port)}:${t.remote_host}:${t.remote_port}`, route.dest];
  console.log(`--- ${new Date().toISOString()} lease ${id} for ${lease.who}: ssh ${args.join(" ")}`);
  const ssh = Bun.spawn(["ssh", ...args], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });

  let reason = "";
  const stop = (why: string) => {
    reason ||= why;
    ssh.kill();
  };
  process.on("SIGTERM", () => stop("released"));
  process.on("SIGINT", () => stop("released"));
  const timer = setInterval(() => {
    if (Date.now() >= lease.expires_at) stop("time was up");
    else if (lease.watch_pid && !pidAlive(lease.watch_pid)) stop("its session ended");
    else if (getLease(id)?.ended_at) stop("released");
  }, 500);
  await ssh.exited;
  clearInterval(timer);
  end(id, reason || (lastLogError(t.name) ?? "ssh exited"));
}

export async function releaseLease(id: string, reason = "released") {
  const lease = getLease(id);
  if (!lease) throw new Error(`no lease ${id}`);
  if (lease.ended_at) return false;
  end(id, reason);
  if (lease.pid) await killPid(lease.pid);
  return true;
}

export async function releaseAllOf(tunnelId: number) {
  const t = getTunnel(tunnelId);
  for (const l of await listLeases()) if (l.tunnel === t?.name) await releaseLease(l.id, "the tunnel was changed or deleted");
}
