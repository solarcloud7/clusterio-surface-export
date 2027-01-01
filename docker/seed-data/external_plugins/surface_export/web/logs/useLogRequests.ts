import { useEffect, useRef, useState } from "react";
import type { SurfaceExportPlugin } from "../shared/view-models.js";
import { getErrorMessage } from "../shared/utils.js";

export function useLogRequests(plugin: SurfaceExportPlugin) {
	const [requests, setRequests] = useState<Record<string, { loading: boolean; error?: string }>>({});
	const generations = useRef(new Map<string, number>());
	const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
	useEffect(() => () => { timers.current.forEach(clearTimeout); generations.current.clear(); }, []);
	const load = (id: string) => {
		const generation = (generations.current.get(id) || 0) + 1;
		generations.current.set(id, generation);
		setRequests(prev => ({ ...prev, [id]: { loading: true } }));
		let expired = false;
		const timer = setTimeout(() => {
			expired = true;
			if (generations.current.get(id) !== generation) return;
			setRequests(prev => ({ ...prev, [id]: { loading: false, error: "The request timed out. Check the connection and retry." } }));
		}, 15000);
		timers.current.add(timer);
		plugin.loadTransactionLog(id).then(() => {
			if (generations.current.get(id) === generation) setRequests(prev => ({ ...prev, [id]: { loading: false } }));
		}, err => {
			if (!expired && generations.current.get(id) === generation) setRequests(prev => ({ ...prev, [id]: { loading: false, error: getErrorMessage(err, "Request failed") } }));
		}).finally(() => { clearTimeout(timer); timers.current.delete(timer); });
	};
	return { requests, load };
}
