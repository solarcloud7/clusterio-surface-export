import type { ArrivalWarning } from "../../shared/dto.js";

/** Each new warning writes the whole list once more. The server's own log names every loss. */
export const MAX_ARRIVAL_WARNINGS = 20;
const MAX_TEXT_CHARS = 512;

/** Reads what the game says it could not put back after the original was gone. */
export function readArrivalWarnings(value: unknown): ArrivalWarning[] {
	return (Array.isArray(value) ? value : []).flatMap(entry => {
		const { code, count, text } = (entry ?? {}) as Partial<ArrivalWarning>;
		return typeof code === "string" && Number.isInteger(count) && typeof text === "string"
			? [{ code, count: count!, text: text.slice(0, MAX_TEXT_CHARS) }] : [];
	});
}

/** The game repeats a warning with a repeated answer, so the same one counts once. */
export function newArrivalWarnings(known: ArrivalWarning[], reported: ArrivalWarning[]): ArrivalWarning[] {
	const added: ArrivalWarning[] = [];
	for (const warning of reported) {
		if (![...known, ...added].some(({ code, count, text }) => code === warning.code && count === warning.count && text === warning.text)) added.push(warning);
	}
	return added;
}
