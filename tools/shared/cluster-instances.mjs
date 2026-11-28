// cluster-instances — live instance identity by assigned host, independent of instance names and host ids
// requires: clusterioctl `instance list --output json` and `host list --output json` (Clusterio 2.1 or newer);
//           for data directories, a listing of /clusterio/data/instances/*/instance.json from the host container
// produces: the instance assigned to each host number (id, name, host, container), where host number N is the
//           host named clusterio-host-N whatever id the controller gave it — when a host carries several
//           instances, the one named like its seed directory — a name-or-id lookup for explicit overrides,
//           and each instance's host data directory matched by instance.id; parseInstanceList still reads the
//           table form for callers that only need names and statuses
// does not: rename, create or assign instances, guess between several instances none of which carries the
//           seed name, guess between two hosts of one name, or treat data directory names as live identity

export const INSTANCE_DIRS_SCRIPT = "for f in /clusterio/data/instances/*/instance.json; do "
	+ "[ -f \"$f\" ] && printf '%s\\t' \"$f\" && tr -d '\\n\\r' < \"$f\" && echo; done";

export function parseInstanceList(output) {
	const lines = String(output).split(/\r?\n/).filter(line => line.includes("|"));
	const header = lines.shift()?.split("|").map(cell => cell.trim());
	if (!header?.includes("name") || !header.includes("status")) return [];
	return lines.filter(line => !/^[-\s|]+$/.test(line)).map(line => {
		const cells = line.split("|").map(cell => cell.trim());
		return Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""]));
	}).filter(row => row.name);
}

export const HOST_NAME = /^clusterio-host-(\d+)$/;

export function parseCtlJson(output, what) {
	const text = String(output);
	const line = text.split(/\r?\n/).map(candidate => candidate.trim()).findLast(candidate => candidate.startsWith("["));
	let parsed;
	if (line !== undefined) {
		try { parsed = JSON.parse(line); }
		catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}
	if (!Array.isArray(parsed)) {
		throw new Error(`clusterioctl ${what} --output json returned no JSON array; raw output: ${text.trim().slice(0, 500) || "(empty)"}`);
	}
	return parsed;
}

export function hostNumbersById(hostOutput) {
	const numbers = new Map(), ids = new Map();
	for (const host of parseCtlJson(hostOutput, "host list")) {
		const match = HOST_NAME.exec(host?.name ?? "");
		if (!match || host.isDeleted) continue;
		const number = Number(match[1]);
		if (ids.has(number)) throw new Error(`two hosts are named ${host.name} (ids ${ids.get(number)} and ${host.id}); host ${number} is ambiguous`);
		ids.set(number, host.id);
		numbers.set(host.id, number);
	}
	return numbers;
}

export function parseInstanceRows(instanceOutput, hostOutput) {
	const numbers = hostNumbersById(hostOutput);
	return parseCtlJson(instanceOutput, "instance list").map(row => {
		if (!Number.isSafeInteger(row?.id)) throw new Error(`clusterioctl instance list row ${JSON.stringify(row?.name)} has no integer id (${JSON.stringify(row?.id)})`);
		const assignedHostId = row.assignedHost ?? null;
		return { ...row, name: String(row.name), status: String(row.status ?? ""), assignedHostId,
			assignedHost: numbers.has(assignedHostId) ? String(numbers.get(assignedHostId)) : "" };
	});
}

function describe(rows) {
	return rows.map(row => `${row.name} (id ${row.id}, host ${row.assignedHost
		|| (row.assignedHostId === null || row.assignedHostId === undefined ? "unassigned" : `id ${row.assignedHostId}, not a clusterio-host-N`)})`).join(", ") || "none";
}

export function instanceForHost(rows, host, seedName) {
	const matches = rows.filter(row => row.assignedHost === String(host));
	if (matches.length === 1) return matches[0];
	const seeded = matches.length > 1 && seedName ? matches.filter(row => row.name === seedName) : [];
	if (seeded.length === 1) return seeded[0];
	throw new Error(`host ${host} has ${matches.length ? `${matches.length} assigned instances` : "no assigned instance"}`
		+ `${matches.length > 1 ? `, none uniquely named like its seed (${seedName || "no seed name"})` : ""}; `
		+ `expected exactly one. Instances: ${describe(rows)}. Name the instance explicitly (by name or id) instead.`);
}

export function instanceByNameOrId(rows, value) {
	const wanted = String(value).trim();
	const byId = /^\d+$/.test(wanted) ? rows.filter(row => String(row.id) === wanted) : [];
	const matches = byId.length ? byId : rows.filter(row => row.name === wanted);
	if (matches.length === 1) return matches[0];
	throw new Error(`${matches.length ? `${matches.length} instances match` : "no instance matches"} ${JSON.stringify(wanted)}; instances: ${describe(rows)}`);
}

export function parseInstanceDirs(output) {
	return String(output).split(/\r?\n/).filter(line => line.includes("\t")).map(line => {
		const tab = line.indexOf("\t");
		const file = line.slice(0, tab);
		let config;
		try { config = JSON.parse(line.slice(tab + 1)); }
		catch (error) { throw new Error(`${file} is not readable JSON: ${error.message}`); }
		return { dir: file.replace(/\/instance\.json$/, ""), id: Number(config["instance.id"]) };
	});
}

export function instanceDirFor(dirs, id, container) {
	const matches = dirs.filter(entry => entry.id === id);
	if (matches.length === 1) return matches[0].dir;
	throw new Error(`${container} has ${matches.length} instance directories for instance ${id}`
		+ ` (found: ${dirs.map(entry => `${entry.dir}=${entry.id}`).join(", ") || "none"})`);
}

export function createInstanceResolver({ list, hostList, readDirs, hosts = {} }) {
	let rows;
	const dirs = new Map();
	const all = () => rows ??= parseInstanceRows(list(), hostList());
	const locate = row => {
		const host = Number(row.assignedHost);
		if (!Number.isSafeInteger(host) || host <= 0) throw new Error(`instance ${row.name} (id ${row.id}) is not assigned to a clusterio-host-N host`);
		return { id: row.id, name: row.name, host, container: hosts[host]?.container ?? `surface-export-host-${host}` };
	};
	return {
		all,
		forHost: host => locate(instanceForHost(all(), host, hosts[host]?.instance)),
		byNameOrId: value => locate(instanceByNameOrId(all(), value)),
		dataDir(record) {
			if (!dirs.has(record.container)) dirs.set(record.container, parseInstanceDirs(readDirs(record.container)));
			return instanceDirFor(dirs.get(record.container), record.id, record.container);
		},
	};
}
