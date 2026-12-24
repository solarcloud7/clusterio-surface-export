import { Alert } from "antd";
import type { SurfaceExportState } from "./view-models.js";

export default function FileProblems({ state }: { state: Pick<SurfaceExportState, "tree"> }) {
	return <>{state.tree?.fileProblems.map(problem => <Alert key={problem.file} data-testid="file-problem" style={{ marginBottom: 16 }} type="error" showIcon
		message={problem.title} description={problem.description} />)}</>;
}
