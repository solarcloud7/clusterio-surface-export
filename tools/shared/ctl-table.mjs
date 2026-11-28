// ctl-table — rows of a clusterioctl table in its default (human) output, keyed by the header row
// requires: the text clusterioctl printed for a list command
// produces: findTable(text, columns) — { columns, rows } for the first line that carries every named column as a
//           cell (the first line with a `|` when none is named), or undefined; rows are objects with every header
//           as a key, a missing cell reads "" and separator lines are skipped;
//           parseTable(text, columns) — those rows, or [] when there is no such table;
//           requireColumns(text, columns, what) — those rows, no rows for blank output (what an empty list
//           prints), or an error naming the columns and the raw output
// does not: read `--output json`, convert cell types, validate values, or accept a table without a header row
const cellsOf = line => line.split("|").map(cell => cell.trim());
const SEPARATOR = /^[-+\s|]+$/;

export function findTable(text, columns = []) {
	const lines = String(text).split(/\r?\n/).filter(line => line.includes("|"));
	const at = lines.findIndex(line => {
		const cells = cellsOf(line);
		return columns.every(column => cells.includes(column));
	});
	if (at < 0) return undefined;
	const header = cellsOf(lines[at]);
	const rows = lines.slice(at + 1).filter(line => !SEPARATOR.test(line)).map(line => {
		const cells = cellsOf(line);
		return Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""]));
	});
	return { columns: header, rows };
}

export function parseTable(text, columns = []) {
	return findTable(text, columns)?.rows ?? [];
}

export function requireColumns(text, columns, what) {
	const table = findTable(text, columns);
	if (table) return table.rows;
	const raw = String(text).trim();
	if (!raw) return [];
	throw new Error(`clusterioctl ${what} has no ${columns.join("/")} header row; raw output: ${raw.slice(0, 500)}`);
}
