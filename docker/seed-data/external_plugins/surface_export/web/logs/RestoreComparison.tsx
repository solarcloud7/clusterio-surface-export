import { record } from "./evidence.js";
import { restoreIssue } from "../../shared/dto.js";

const texts = (value: unknown) => Array.isArray(value) ? value.map(String) : [];

/** What the game found when it compared a restored platform with its stored copy. Without its report nothing is claimed. */
export default function RestoreComparison({ report }: { report: unknown }) {
	const { differences, ...found } = record(report);
	if (report == null) return null;
	const issue = restoreIssue(report);
	const lines = texts(found.lines), notes = texts(found.notes);
	return <div data-testid="restore-comparison">
		{issue === "differences" ? `The restored platform differs from its stored copy in ${differences} ${differences === 1 ? "place" : "places"}. It was kept.`
			: issue !== "incomplete" ? "No differences found in the recorded checks."
				: differences === 0 ? "No difference was found, but not everything could be compared."
					: "The comparison has no usable difference count."}
		{lines.length > 0 && <ul className="se-outcome-list">{lines.map(line => <li key={line}>{line}</li>)}</ul>}
		{notes.map(note => <div key={note} className="se-muted">{note}</div>)}
	</div>;
}
