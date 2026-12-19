import { readFileSync } from "node:fs";
import luaparse from "./vendor/luaparse.cjs";

// Read the exact literal table consumed by Factorio. Comments and unrelated identifiers
// cannot create a mapping. The API indexes describe permissions, not runtime values.
export function entityFlags(source = readFileSync(new URL("../module/core/entity-flags.lua", import.meta.url), "utf8")) {
	const { body } = luaparse.parse(source, { encodingMode: "x-user-defined" });
	const table = body[0]?.arguments?.[0];
	if (body.length !== 1 || body[0].type !== "ReturnStatement" || body[0].arguments.length !== 1
		|| table.type !== "TableConstructorExpression" || !table.fields.length) {
		throw new Error("entity-flags.lua must return one nonempty literal table");
	}
	const flags = new Map();
	for (const { type, key, value } of table.fields) {
		if (type !== "TableKeyString" || value.type !== "StringLiteral" || !/^[a-z][a-z0-9-]*$/.test(value.value)
			|| flags.has(key.name)) throw new Error("Expected a unique attribute and literal entity type");
		flags.set(key.name, value.value);
	}
	return flags;
}

export function flagDrift(flags, ...indexes) {
	const failures = [];
	for (const [name, type] of flags) {
		const subclass = type.split("-").map(word => word[0].toUpperCase() + word.slice(1)).join("");
		for (const index of indexes) {
			const field = index.classes.LuaEntity?.[name];
			if (field?.kind !== "attribute" || field.read !== true || field.write !== true
				|| !Array.isArray(field.subclasses) || !field.subclasses.includes(subclass)) {
				failures.push(`LuaEntity.${name} requires read/write on ${subclass} at ${index.application_version}`);
			}
		}
	}
	return failures;
}
