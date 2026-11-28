"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const lib = require("@clusterio/lib");

const { isInstanceRouteRejection } = require(path.join(__dirname, "..", "dist", "node", "lib", "request-errors.js"));
const upstream = (pkg, ...file) => fs.readFileSync(path.join(__dirname, "..", "node_modules", "@clusterio", pkg, "dist", "node", "src", ...file), "utf8");

function methodBody(source, signature) {
	const start = source.indexOf(`\n    ${signature}`);
	assert.notEqual(start, -1, `${signature} not found`);
	assert.equal(source.indexOf(`\n    ${signature}`, start + 1), -1, `${signature} is defined twice`);
	const end = source.indexOf("\n    }\n", start);
	assert.notEqual(end, -1, `${signature} has no end`);
	return source.slice(start, end);
}

test("the pinned controller's sendRequest throws the instance rejections the classifier accepts, before it sends", () => {
	const body = methodBody(upstream("controller", "Controller.js"), "sendRequest(request, dst) {");
	const instanceBranch = body.slice(body.indexOf("dst.type === lib.Address.instance"), body.indexOf("dst.type === lib.Address.host"));
	const send = body.indexOf("return connection.sendRequest(request, dst);");
	assert.ok(send > body.indexOf("dst.type === lib.Address.host"), "sendRequest no longer sends after its routing checks");
	for (const [source, error] of [
		["this.instances.getForRequest(dst.id)", null],
		['throw new lib.ConflictError("Instance is not assigned to a host")', new lib.ConflictError("Instance is not assigned to a host")],
		['throw new lib.UnavailableError("Host containing instance is not connected")', new lib.UnavailableError("Host containing instance is not connected")],
	]) {
		assert.ok(instanceBranch.includes(source), `Controller.sendRequest no longer contains ${source}; re-derive lib/request-errors.ts before bumping the pin`);
		if (error) assert.equal(isInstanceRouteRejection(error), true, error.message);
	}
	const lookup = methodBody(upstream("controller", "InstanceManager.js"), "getForRequest(instanceId) {");
	assert.ok(lookup.includes("throw new lib.NotFoundError(`Instance with ID ${instanceId} does not exist`)"));
	assert.equal(isInstanceRouteRejection(new lib.NotFoundError("Instance with ID 12 does not exist")), true);
});

test("the pinned host answers a request for an instance it has no connection to, as the classifier expects", () => {
	const source = upstream("host", "Host.js");
	const reply = 'origin.connector.sendResponseError(new lib.ResponseError(msg || "Instance is not running.", "UnavailableError"), message.src);';
	assert.equal(source.split(reply).length, 2, "Host.js no longer answers an unroutable instance request exactly once with this text");
	const before = source.slice(0, source.indexOf(reply));
	assert.ok(before.lastIndexOf("else if (!nextHop) {") > before.lastIndexOf("this.sendMessage(nextHop, message, origin)"),
		"the answer is no longer inside the branch taken when there is no connection to forward to");
	const revived = lib.Link.errorFromResponse(lib.ResponseError.fromJSON(JSON.parse(JSON.stringify(
		new lib.ResponseError("Instance is not running.", "UnavailableError")))));
	assert.ok(revived instanceof lib.UnavailableError);
	assert.equal(isInstanceRouteRejection(revived), true);
});

test("the pinned link revives an error without a registered class as InternalServerError, which stays uncertain", () => {
	assert.ok(upstream("lib", "link", "link.js").includes(
		"const Class = response.code && this._errorsByName.get(response.code) || libErrors.InternalServerError;"));
	for (const response of [new lib.ResponseError("Instance is not running."), new lib.ResponseError("Instance is not running.", "NoSuchClass")]) {
		const revived = lib.Link.errorFromResponse(response);
		assert.ok(revived instanceof lib.InternalServerError);
		assert.equal(isInstanceRouteRejection(revived), false);
	}
});

test("rejections the controller's message router sends to other links are not accepted from a controller send", () => {
	const router = upstream("controller", "ControllerRouter.js");
	for (const message of ["Instance 12 does not exist", "Instance 12 is not assigned a host", "Assigned host for instance 12 is offline"]) {
		assert.ok(router.includes(message.replace("12", "${dst.id}")), `ControllerRouter.js no longer builds "${message}"`);
		assert.equal(isInstanceRouteRejection(new lib.UnavailableError(message)), false, message);
	}
});
