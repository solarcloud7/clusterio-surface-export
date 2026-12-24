import assert from "node:assert/strict";
import { test } from "node:test";
import { alertStaleness } from "../../tools/surface-export/platform-state.mjs";

// The rule of still_applies in module/core/route-alerts.lua. A lock pauses the ship, so its state says nothing about a path.
test("a no_path alert of a locked ship is kept", () => {
	const alert = { kind: "no_path", platform_name: "ship" }, states = [{ name: "no_path", value: 5 }, { name: "paused", value: 7 }];
	assert.deepEqual(alertStaleness(alert, { name: "ship", state: 7, paused: true, lock: { kind: "transfer" } }, states), []);
	assert.deepEqual(alertStaleness(alert, { name: "ship", state: 7, paused: true }, states), ["platform no longer has no path"]);
	assert.deepEqual(alertStaleness(alert, { name: "other", state: 7, lock: {} }, states), ["recorded for ship"]);
});
