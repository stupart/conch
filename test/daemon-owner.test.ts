import { expect, test } from "bun:test";
import type { DaemonIdentity } from "../src/daemon-identity.ts";
import { renderServicePlist, serviceInstallRefusal, serviceOff } from "../src/install.ts";

/** The launchd service names itself as the daemon's owner, and `conch service off` unloads it by label. */

test("the launchd plist names launchd as the daemon's owner", () => {
  const plist = renderServicePlist({
    daemonArgv: ["/usr/local/bin/conch", "daemon"],
    conchRoot: "/checkout",
    path: "/usr/bin:/bin",
    carriedEnv: "",
  });
  expect(plist).toContain("<key>CONCH_STARTED_BY</key><string>launchd</string>");
  expect(plist).toContain("<string>/usr/local/bin/conch</string><string>daemon</string>");
  // A daemon that exits 0 because another owns the socket is not restarted every ten seconds; a crash still is.
  expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  expect(Bun.spawnSync(["/usr/bin/plutil", "-lint", "-"], { stdin: new Blob([plist]) }).exitCode).toBe(0);
});

test("service off unloads the agent by label and drops the plist — never a kill by pattern", () => {
  const ran: string[][] = [];
  const unlinked: string[] = [];
  serviceOff(502, "/tmp/agent.plist", (argv) => ran.push(argv), (path) => unlinked.push(path));
  expect(ran).toEqual([["launchctl", "bootout", "gui/502/com.conch.daemon"]]);
  expect(unlinked).toEqual(["/tmp/agent.plist"]);
  // A plist already gone is the same outcome, not an error.
  expect(() => serviceOff(502, "/gone.plist", () => {}, () => { throw new Error("ENOENT"); })).not.toThrow();
});

test("service install refuses while the Mac app's daemon runs on the service's socket, and only then", () => {
  // Written at 100 s by a process that began at 99 s.
  const app: DaemonIdentity = { pid: 4242, version: "1.0.0", startedBy: "app", startedAt: 100_000, socketPath: "/tmp/conch.sock" };
  const began = () => 99_000;
  const { socketPath: _socket, ...unnamed } = app;
  expect(serviceInstallRefusal(app, began)).toEqual(expect.any(String));
  // An app from before the identity named its socket.
  expect(serviceInstallRefusal(unnamed, began)).toEqual(expect.any(String));
  expect(serviceInstallRefusal({ ...app, startedBy: "launchd" }, began)).toBeNull();
  expect(serviceInstallRefusal({ ...app, startedBy: "terminal" }, began)).toBeNull();
  // A test's daemon on its own socket isn't the one launchd's would meet, whatever socket the installing shell names.
  expect(serviceInstallRefusal({ ...app, socketPath: "/tmp/conch-e2e.sock" }, began)).toBeNull();
  // After a crash: the pid taken since by a process that began after the file was written, or by none.
  expect(serviceInstallRefusal(app, () => 160_000)).toBeNull();
  expect(serviceInstallRefusal(app, () => null)).toBeNull();
  expect(serviceInstallRefusal(null, began)).toBeNull();
});
