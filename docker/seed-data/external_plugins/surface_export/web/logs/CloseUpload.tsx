import { useState } from "react";
import { Button, Modal, message } from "antd";
import { useAccount } from "@clusterio/web_ui";
import { PERMISSIONS } from "../../messages.js";
import { sayWhyThereIsNoAnswer } from "../shared/request-failure.js";
import type { SurfaceExportPlugin, TransferSummary } from "../shared/view-models.js";

/** For an upload that stays open although its server no longer has the result. Only a person can find out whether the ship arrived. */
export default function CloseUpload({ row, plugin }: { row: TransferSummary; plugin: SurfaceExportPlugin }) {
	const account = useAccount();
	const [modal, modalContext] = Modal.useModal();
	const [closing, setClosing] = useState(false);
	if (account.hasPermission(PERMISSIONS.RECOVERY_RESOLVE) !== true) return null;

	const close = async () => {
		setClosing(true);
		try {
			const result = await plugin.closeUnknownUpload(row.transferId);
			if (result.success) message.success("The import was closed without a result", 6);
			else message.error(`The import was not closed. ${result.error}`, 10);
		} catch (error) {
			console.warn("The closing of an import has no result", error);
			sayWhyThereIsNoAnswer("Close the import", error, "Look at the import on this page. If it is still open, close it again.");
		} finally {
			setClosing(false);
		}
	};
	const confirm = () => modal.confirm({
		title: "Close this import without a result?", okText: "Close without a result", okButtonProps: { danger: true },
		content: <>
			<p>Look at the platforms of <b>{row.targetInstanceName || "the destination server"}</b> first: did <b>{row.platformName || "the platform"}</b> arrive there?</p>
			<p>Closing changes nothing on that server. The history then says that the result is unknown, and transfers that wait for this import can start.</p>
		</>,
		onOk: close,
	});
	return <>{modalContext}<Button size="small" className="se-outcome-inspect" loading={closing} disabled={closing} onClick={confirm}>Close without a result</Button></>;
}
