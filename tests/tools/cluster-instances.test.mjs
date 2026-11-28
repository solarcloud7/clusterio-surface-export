import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
	createInstanceResolver, hostNumbersById, instanceByNameOrId, instanceDirFor, instanceForHost, parseInstanceDirs,
	parseInstanceRows as parseRows,
} from "../../tools/shared/cluster-instances.mjs";

const HOST_IDS = { 1: 379776037, 2: 814790840 };
const HOSTS = JSON.stringify(Object.entries(HOST_IDS).map(([number, id]) =>
	({ version: "2.1.2", name: `clusterio-host-${number}`, id, connected: true, isDeleted: false })));
const table = rows => JSON.stringify(rows.map(([name, id, host, status = "running"]) => ({
	name, id, ...(host === "" ? {} : { assignedHost: HOST_IDS[host] ?? host }), gamePort: 34000 + 100 * Number(host || 0), status,
	factorioVersion: "2.1.22", startedAtMs: 1, updatedAtMs: 2, excludeFromStartAll: false, isTemplate: false,
})));
const parseInstanceRows = (instances, hosts = HOSTS) => parseRows(instances, hosts);
const SEEDED = table([["clusterio-host-1-instance-1", 836570928, 1], ["clusterio-host-2-instance-1", 902099405, 2]]);
const RENAMED = table([["Dev One", 836570928, 1], ["Dev Two", 902099405, 2, "stopped"]]);
const dirLine = (dir, id) => `${dir}/instance.json\t{\t"instance.name": "x",\t"instance.id": ${id},\t"instance.assigned_host": 1}`;

test("the clusterioctl JSON lists resolve each host number to its instance id through the host name", () => {
	const rows = parseInstanceRows(SEEDED);
	assert.deepEqual([1, 2].map(host => instanceForHost(rows, host).id), [836570928, 902099405]);
	assert.equal(instanceForHost(rows, 2).name, "clusterio-host-2-instance-1");
});

test("renamed instances with spaces resolve to the same ids by host", () => {
	const rows = parseInstanceRows(RENAMED);
	assert.deepEqual([1, 2].map(host => instanceForHost(rows, host).id), [836570928, 902099405]);
	assert.equal(instanceForHost(rows, 1).name, "Dev One");
	assert.equal(instanceForHost(rows, 2).status, "stopped");
});

test("a host with no instance or two instances is refused and names the candidates", () => {
	const rows = parseInstanceRows(table([["Dev One", 1, 1], ["Seed retry", 3, 1], ["Dev Two", 2, 2]]));
	assert.throws(() => instanceForHost(rows, 1), /host 1 has 2 assigned instances.*Dev One \(id 1, host 1\), Seed retry \(id 3, host 1\)/);
	assert.throws(() => instanceForHost(rows, 3), /host 3 has no assigned instance/);
	assert.throws(() => instanceForHost(parseInstanceRows(table([["Dev One", 1, ""]])), 1), /no assigned instance.*Dev One \(id 1, host unassigned\)/);
});

test("a host id is never read as a host number", () => {
	const rows = parseInstanceRows(table([["Dev One", 10, 1], ["Elsewhere", 11, 2]]),
		JSON.stringify([{ name: "clusterio-host-1", id: 2 }, { name: "spare", id: 1 }, { name: "clusterio-host-2", id: 814790840, isDeleted: true }]));
	assert.deepEqual(rows.map(row => [row.name, row.assignedHost, row.assignedHostId]), [["Dev One", "", 379776037], ["Elsewhere", "", 814790840]]);
	const swapped = parseInstanceRows(JSON.stringify([{ name: "On two", id: 20, assignedHost: 2, status: "running" }, { name: "On one", id: 21, assignedHost: 1, status: "running" }]),
		JSON.stringify([{ name: "clusterio-host-1", id: 2 }, { name: "clusterio-host-2", id: 1 }]));
	assert.equal(instanceForHost(swapped, 1).name, "On two");
	assert.equal(instanceForHost(swapped, 2).name, "On one");
	assert.throws(() => instanceForHost(parseInstanceRows(table([["Stray", 30, 7]])), 7), /host 7 has no assigned instance.*Stray \(id 30, host id 7, not a clusterio-host-N\)/);
	assert.throws(() => hostNumbersById(JSON.stringify([{ name: "clusterio-host-1", id: 5 }, { name: "clusterio-host-1", id: 6 }])),
		/two hosts are named clusterio-host-1 \(ids 5 and 6\); host 1 is ambiguous/);
	assert.deepEqual([...hostNumbersById(JSON.stringify([{ name: "clusterio-host-1", id: 5, isDeleted: true }, { name: "clusterio-host-1", id: 6 }]))], [[6, 1]]);
});

test("a failed or unrecognised list is an error carrying the raw output, never zero instances", () => {
	assert.throws(() => parseInstanceRows(""), /instance list --output json returned no JSON array; raw output: \(empty\)/);
	assert.throws(() => parseInstanceRows("Error: Failed to connect to controller"), /raw output: Error: Failed to connect/);
	assert.throws(() => parseInstanceRows("name | id | assignedHost\n---\nDev One | 1 | 1\n"), /instance list --output json returned no JSON array/);
	assert.throws(() => parseInstanceRows("Command ran successfully"), /returned no JSON array; raw output: Command ran successfully/);
	assert.throws(() => parseInstanceRows(table([["Dev One", 1, 1]]), "Error: not connected"), /host list --output json returned no JSON array; raw output: Error: not connected/);
	assert.throws(() => parseInstanceRows(table([["Dev One", "abc", 1]])), /has no integer id/);
	const noisy = `(node:7) [DEP0040] DeprecationWarning: the punycode module is deprecated\n${table([["Dev One", 5, 1]])}\n(node:7) trailing [notice]\n`;
	assert.deepEqual(parseInstanceRows(noisy, `[warn] slow start\n${HOSTS}\n`).map(row => [row.name, row.id, row.assignedHost]), [["Dev One", 5, "1"]]);
});

test("a second instance on a host defers to the seed-named one, and refuses when none carries the seed name", () => {
	const gallery = ["surface-export-lab-gallery", 907164846, 2];
	const seedNamed = parseInstanceRows(table([["clusterio-host-1-instance-1", 836570928, 1], gallery, ["clusterio-host-2-instance-1", 902099405, 2]]));
	assert.equal(instanceForHost(seedNamed, 2, "clusterio-host-2-instance-1").id, 902099405);
	assert.equal(instanceForHost(seedNamed, 1, "Dev One").id, 836570928);
	const renamed = parseInstanceRows(table([["Dev One", 836570928, 1], gallery, ["Dev Two", 902099405, 2]]));
	assert.throws(() => instanceForHost(renamed, 2, "clusterio-host-2-instance-1"),
		/host 2 has 2 assigned instances, none uniquely named like its seed \(clusterio-host-2-instance-1\)/);
	assert.throws(() => instanceForHost(renamed, 2), /none uniquely named like its seed \(no seed name\)/);
	const resolver = createInstanceResolver({ hosts: { 2: { container: "surface-export-host-2", instance: "clusterio-host-2-instance-1" } },
		list: () => table([["clusterio-host-2-instance-1", 902099405, 2], gallery]), hostList: () => HOSTS, readDirs: () => "" });
	assert.equal(resolver.forHost(2).id, 902099405);
});

test("overrides match an id before a name, and refuse ambiguity", () => {
	const rows = parseInstanceRows(table([["Dev One", 836570928, 1], ["902099405", 7, 1], ["Dev Two", 902099405, 2]]));
	assert.equal(instanceByNameOrId(rows, "Dev One").id, 836570928);
	assert.equal(instanceByNameOrId(rows, "902099405").name, "Dev Two");
	assert.throws(() => instanceByNameOrId(rows, "Dev Three"), /no instance matches "Dev Three"/);
	assert.throws(() => instanceByNameOrId(parseInstanceRows(table([["Dup", 1, 1], ["Dup", 2, 2]])), "Dup"), /2 instances match "Dup"/);
});

test("the data directory is matched by instance.id when its name differs from the instance name", () => {
	const dirs = parseInstanceDirs([dirLine("/clusterio/data/instances/clusterio-host-1-instance-1", 836570928),
		dirLine("/clusterio/data/instances/Dev One", 5)].join("\n"));
	assert.equal(instanceDirFor(dirs, 836570928, "surface-export-host-1"), "/clusterio/data/instances/clusterio-host-1-instance-1");
	assert.equal(instanceDirFor(dirs, 5, "surface-export-host-1"), "/clusterio/data/instances/Dev One");
	assert.throws(() => instanceDirFor(dirs, 902099405, "surface-export-host-1"), /surface-export-host-1 has 0 instance directories for instance 902099405/);
	assert.throws(() => parseInstanceDirs("/x/instance.json\t{broken"), /\/x\/instance.json is not readable JSON/);
});

test("the resolver reads each list once, follows an override's assigned host, and caches directory listings per container", () => {
	let lists = 0, hostLists = 0;
	const reads = [];
	const resolver = createInstanceResolver({
		hosts: { 1: { container: "surface-export-host-1" }, 2: { container: "surface-export-host-2" } },
		list: () => { lists++; return RENAMED; },
		hostList: () => { hostLists++; return HOSTS; },
		readDirs: container => { reads.push(container); return dirLine("/clusterio/data/instances/clusterio-host-2-instance-1", 902099405); },
	});
	assert.deepEqual(resolver.forHost(1), { id: 836570928, name: "Dev One", host: 1, container: "surface-export-host-1" });
	const override = resolver.byNameOrId("Dev Two");
	assert.deepEqual(override, { id: 902099405, name: "Dev Two", host: 2, container: "surface-export-host-2" });
	assert.equal(resolver.dataDir(override), "/clusterio/data/instances/clusterio-host-2-instance-1");
	assert.equal(resolver.dataDir(resolver.forHost(2)), "/clusterio/data/instances/clusterio-host-2-instance-1");
	assert.deepEqual([lists, hostLists], [1, 1]);
	assert.deepEqual(reads, ["surface-export-host-2"]);
});

const noPowerShell = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status !== 0;

test("the PowerShell helpers resolve the same host, id and directory from the same text", { skip: noPowerShell }, () => {
	const script = `
. ./tools/shared/instance-identity.ps1
$rows = @(ConvertFrom-InstanceList -Raw @($env:SE_LIST -split "\\n") -HostsRaw @($env:SE_HOSTS))
$picked = Select-InstanceForHost -Instances $rows -HostNumber 2
$dir = Select-InstanceDataDir -Raw @($env:SE_DIRS -split "\\n") -InstanceId $picked.Id -Container fixture
try { Select-InstanceForHost -Instances $rows -HostNumber 3 | Out-Null; $refused = '' } catch { $refused = $_.Exception.Message }
$crowded = @(ConvertFrom-InstanceList -Raw @($env:SE_CROWDED -split "\\n") -HostsRaw @($env:SE_HOSTS))
$tiebreak = (Select-InstanceForHost -Instances $crowded -HostNumber 2 -SeedName 'clusterio-host-2-instance-1').Id
try { Select-InstanceForHost -Instances $crowded -HostNumber 2 -SeedName 'Dev Two' | Out-Null; $ambiguous = '' } catch { $ambiguous = $_.Exception.Message }
$seed = Get-SeedInstanceName -HostNumber 2
try { ConvertFrom-InstanceList -Raw @('Error: not connected') -HostsRaw @($env:SE_HOSTS) | Out-Null; $empty = '' } catch { $empty = $_.Exception.Message }
try { ConvertFrom-InstanceList -Raw @($env:SE_LIST) -HostsRaw @($env:SE_TWINS) | Out-Null; $twins = '' } catch { $twins = $_.Exception.Message }
$stray = @(ConvertFrom-InstanceList -Raw @($env:SE_LIST) -HostsRaw @($env:SE_OTHER_HOSTS))
$noisy = @(ConvertFrom-InstanceList -Raw @('(node:7) [DEP0040] DeprecationWarning: punycode', $env:SE_LIST, '(node:7) trailing [notice]') -HostsRaw @('[warn] slow start', $env:SE_HOSTS))
if ($noisy.Count -ne $rows.Count -or $noisy[1].Host -ne '2') { throw "noise changed the parse: $($noisy | ConvertTo-Json -Compress)" }
@{ name = $picked.Name; id = $picked.Id; status = $picked.Status; host = $picked.Host; hostId = $picked.HostId; dir = $dir; refused = $refused; empty = $empty; tiebreak = $tiebreak; ambiguous = $ambiguous; seed = $seed; twins = $twins; strayHosts = @($stray | ForEach-Object { $_.Host }) } | ConvertTo-Json -Compress`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", script], {
		cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8",
		env: { ...process.env, SE_LIST: RENAMED, SE_HOSTS: HOSTS,
			SE_TWINS: JSON.stringify([{ name: "clusterio-host-1", id: 5 }, { name: "clusterio-host-1", id: 6 }]),
			SE_OTHER_HOSTS: JSON.stringify([{ name: "clusterio-host-1", id: 2 }, { name: "spare", id: 1 }]), SE_DIRS: dirLine("/clusterio/data/instances/clusterio-host-2-instance-1", 902099405),
			SE_CROWDED: table([["surface-export-lab-gallery", 907164846, 2], ["clusterio-host-2-instance-1", 902099405, 2]]) },
	});
	assert.equal(result.status, 0, result.stderr);
	const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	assert.deepEqual({ name: parsed.name, id: parsed.id, status: parsed.status, host: parsed.host, hostId: parsed.hostId, dir: parsed.dir },
		{ name: "Dev Two", id: "902099405", status: "stopped", host: "2", hostId: "814790840", dir: "/clusterio/data/instances/clusterio-host-2-instance-1" });
	assert.match(parsed.twins, /Two hosts are named clusterio-host-1 \(ids 5 and 6\); host 1 is ambiguous/);
	assert.deepEqual(parsed.strayHosts, ["", ""]);
	assert.match(parsed.refused, /Host 3 has 0 assigned instance\(s\)/);
	assert.match(parsed.empty, /instance list --output json returned no JSON array; raw output: Error: not connected/);
	assert.equal(parsed.tiebreak, "902099405");
	assert.match(parsed.ambiguous, /Host 2 has 2 assigned instance\(s\), none uniquely named like its seed \(Dev Two\)/);
	assert.equal(parsed.seed, "Dev Two");
});

const HOST_CACHE_SCRIPT = `
. ./tools/shared/instance-identity.ps1
$global:calls = [System.Collections.Generic.List[string]]::new()
$global:hostsNow = $env:SE_HOSTS
$global:listNow = $env:SE_LIST
$global:hostFails = $false
function docker {
    $call = $args -join ' '
    $global:LASTEXITCODE = 0
    if ($call -match 'host list --output json$') {
        $global:calls.Add("host@$($args[1])")
        if ($global:hostFails) { $global:LASTEXITCODE = 1; return 'Error: connect ECONNREFUSED' }
        return @('npm notice a new version is available', $global:hostsNow)
    }
    if ($call -match 'instance list --output json$') { $global:calls.Add("instance@$($args[1])"); return @('(node:7) warning: slow start', $global:listNow, '') }
    $global:LASTEXITCODE = 1
    return "unexpected docker call: $call"
}
function Step { param([scriptblock]$Run) $global:calls.Clear(); $rows = @(& $Run); @{ calls = @($global:calls); hosts = @($rows | ForEach-Object { $_.Host }); hostIds = @($rows | ForEach-Object { $_.HostId }) } }
$out = [ordered]@{}
$out.first = Step { Get-ControllerInstanceList }
$out.second = Step { Get-ControllerInstanceList }
$global:hostsNow = $env:SE_RESEEDED_HOSTS; $global:listNow = $env:SE_RESEEDED_LIST
$out.reseeded = Step { Get-ControllerInstanceList }
$out.afterReseed = Step { Get-ControllerInstanceList }
$out.otherController = Step { Get-ControllerInstanceList -Controller other-controller }
$out.otherConfig = Step { Get-ControllerInstanceList -Config /other.json }
Clear-ControllerHostCache
$out.cleared = Step { Get-ControllerInstanceList }
$global:listNow = $env:SE_STRAY_LIST
$out.stray = Step { Get-ControllerInstanceList }
$out.strayAgain = Step { Get-ControllerInstanceList }
$global:listNow = $env:SE_RESEEDED_LIST
$global:hostFails = $true
$out.keptThroughHostOutage = Step { Get-ControllerInstanceList }
try { Get-ControllerInstanceList -Controller unseen | Out-Null; $out.outage = '' } catch { $out.outage = $_.Exception.Message }
$global:hostFails = $false
$out.afterOutage = Step { Get-ControllerInstanceList -Controller unseen }
$out | ConvertTo-Json -Compress -Depth 4
`;

test("the PowerShell instance lookup reads the host list once per controller and again when an assigned host id is unknown", { skip: noPowerShell }, () => {
	const reseededIds = { 1: 1048510158, 2: 844052236 };
	const reseededHosts = JSON.stringify(Object.entries(reseededIds).map(([number, id]) =>
		({ version: "2.1.2", name: `clusterio-host-${number}`, id, connected: true, isDeleted: false })));
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", HOST_CACHE_SCRIPT], {
		cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8",
		env: { ...process.env, SE_LIST: RENAMED, SE_HOSTS: HOSTS, SE_RESEEDED_HOSTS: reseededHosts,
			SE_RESEEDED_LIST: table([["Dev One", 1782368304, reseededIds[1]], ["Dev Two", 469330732, reseededIds[2]]]),
			SE_STRAY_LIST: table([["Dev One", 1782368304, reseededIds[1]], ["Spare", 5, 777]]) },
	});
	assert.equal(result.status, 0, result.stderr);
	const out = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	const controller = "surface-export-controller";
	const both = [`instance@${controller}`, `host@${controller}`], instanceOnly = [`instance@${controller}`];
	assert.deepEqual(out.first, { calls: both, hosts: ["1", "2"], hostIds: [String(HOST_IDS[1]), String(HOST_IDS[2])] });
	assert.deepEqual(out.second, { ...out.first, calls: instanceOnly });
	assert.deepEqual(out.reseeded, { calls: both, hosts: ["1", "2"], hostIds: [String(reseededIds[1]), String(reseededIds[2])] });
	assert.deepEqual(out.afterReseed, { ...out.reseeded, calls: instanceOnly });
	assert.deepEqual(out.otherController.calls, ["instance@other-controller", "host@other-controller"]);
	assert.deepEqual(out.otherConfig.calls, both);
	assert.deepEqual(out.cleared.calls, both);
	assert.deepEqual(out.stray, { calls: both, hosts: ["1", ""], hostIds: [String(reseededIds[1]), "777"] });
	assert.deepEqual(out.strayAgain, out.stray);
	assert.deepEqual(out.keptThroughHostOutage, { ...out.reseeded, calls: instanceOnly });
	assert.match(out.outage, /clusterioctl host list failed \(exit 1\): Error: connect ECONNREFUSED/);
	assert.deepEqual(out.afterOutage.calls, ["instance@unseen", "host@unseen"]);
});

test("the PowerShell table reader keys Clusterio 2.1.2 rows by header and refuses output without one", { skip: noPowerShell }, () => {
	const saves = [
		"instanceId | type | name                   | size    | loaded | loadByDefault | updatedAtMs   | isDeleted | mtime                 ",
		"-------------------------------------------------------------------------------------------------------------------------------",
		"1782368304 | file | lab-gallery-source.zip | 2445057 | false  | false         | 1795843436740 | false     | 11/28/2026, 5:23:50 AM",
		"1782368304 | file | pretest-gallery.zip    | 2407846 | true   | false         | 1795843476875 | false     | 11/28/2026, 5:24:35 AM",
	];
	const script = `
. ./tools/shared/instance-identity.ps1
$lines = @($env:SE_SAVES -split "\\n")
$rows = @(ConvertFrom-CtlTable -Raw $lines -Columns 'name', 'loaded' -What 'instance save list 7')
$noisy = @(ConvertFrom-CtlTable -Raw (@('(node:7) warning: a | b') + $lines) -Columns 'name', 'loaded' -What 'instance save list 7')
try { ConvertFrom-CtlTable -Raw @('Error: not connected') -Columns 'name', 'loaded' -What 'instance save list 7' | Out-Null; $refused = '' } catch { $refused = $_.Exception.Message }
try { ConvertFrom-CtlTable -Raw $lines -Columns 'Name' -What 'instance save list 7' | Out-Null; $cased = '' } catch { $cased = $_.Exception.Message }
$lenient = @(ConvertFrom-CtlTable -Raw @('Error: not connected') -Columns 'name' -What 'instance list' -AllowMissing)
$blank = @(ConvertFrom-CtlTable -Raw @('', '  ') -Columns 'name', 'id' -What 'instance list')
$short = @(ConvertFrom-CtlTable -Raw @('name | id | status', '-----|----|-------', 'Dev One | 7') -Columns 'name' -What 'instance list')
@{ loaded = @($rows | Where-Object { $_.loaded -eq 'true' } | ForEach-Object { $_.name }); count = $rows.Count; mtime = $rows[0].mtime
   noisy = $noisy.Count; refused = $refused; cased = $cased; lenient = $lenient.Count; shortStatus = $short[0].status; shortId = $short[0].id; shortCount = $short.Count; blank = $blank.Count } | ConvertTo-Json -Compress
`;
	const result = spawnSync("pwsh", ["-NoProfile", "-Command", script], {
		cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", env: { ...process.env, SE_SAVES: saves.join("\n") },
	});
	assert.equal(result.status, 0, result.stderr);
	const out = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	assert.deepEqual({ loaded: out.loaded, count: out.count, mtime: out.mtime, noisy: out.noisy, lenient: out.lenient, shortStatus: out.shortStatus, shortId: out.shortId, shortCount: out.shortCount, blank: out.blank },
		{ loaded: ["pretest-gallery.zip"], count: 2, mtime: "11/28/2026, 5:23:50 AM", noisy: 2, lenient: 0, shortStatus: "", shortId: "7", shortCount: 1, blank: 0 });
	assert.match(out.refused, /clusterioctl instance save list 7 has no name\/loaded header row; raw output: Error: not connected/);
	assert.match(out.cased, /has no Name header row/);
});
