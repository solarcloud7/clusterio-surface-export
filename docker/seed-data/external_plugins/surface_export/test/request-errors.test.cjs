"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const lib = require("@clusterio/lib");

const { isInstanceRouteRejection } = require(path.join(__dirname, "..", "dist", "node", "lib", "request-errors.js"));

const REJECTIONS = [
	[lib.UnavailableError, "Host containing instance is not connected"],
	[lib.UnavailableError, "Instance is not running."],
	[lib.ConflictError, "Instance is not assigned to a host"],
	[lib.NotFoundError, "Instance with ID 12 does not exist"],
];

test("every routing rejection the pinned controller and host emit is recognised", () => {
	for (const [Class, message] of REJECTIONS) {
		assert.equal(isInstanceRouteRejection(new Class(message)), true, `${Class.name}: ${message}`);
	}
});

test("a rejection survives the link's error response round trip", () => {
	for (const [Class, message] of REJECTIONS) {
		const revived = lib.Link.errorFromResponse(lib.Link.errorToResponse(new Class(message)));
		assert.ok(revived instanceof Class, `${Class.name} revived as ${revived.constructor.name}`);
		assert.equal(isInstanceRouteRejection(revived), true, message);
	}
});

test("the same message under any other class is not a routing rejection", () => {
	const classes = [Error, lib.ClientError, lib.ServerError, lib.InternalServerError, lib.TimeoutError, lib.SessionLost,
		lib.UnavailableError, lib.ConflictError, lib.NotFoundError];
	for (const [Expected, message] of REJECTIONS) {
		for (const Class of classes) {
			if (Class === Expected) continue;
			assert.equal(isInstanceRouteRejection(new Class(message)), false, `${Class.name}: ${message}`);
		}
	}
});

test("an unregistered remote failure arrives as InternalServerError and stays uncertain", () => {
	const revived = lib.Link.errorFromResponse(lib.Link.errorToResponse(new Error("Instance is not running.")));
	assert.ok(revived instanceof lib.InternalServerError);
	assert.equal(isInstanceRouteRejection(revived), false);
});

test("near-miss messages, lost sessions and non-errors are not routing rejections", () => {
	for (const error of [
		new lib.UnavailableError("Instance is not running"),
		new lib.UnavailableError("Host is not connected"),
		new lib.UnavailableError("Instance 12 does not exist"),
		new lib.UnavailableError("Instance 12 is not assigned a host"),
		new lib.UnavailableError("Assigned host for instance 12 is offline"),
		new (class Relayed extends lib.UnavailableError {})("Message would return back to sender controller."),
		new lib.UnavailableError("Unroutable destination"),
		new lib.NotFoundError("Instance with ID twelve does not exist"),
		new lib.NotFoundError("save.zip does not exist"),
		new lib.ConflictError("Source instance is not assigned a host"),
		new lib.SessionLost("Session Lost"),
		{ message: "Instance is not running.", code: "UnavailableError" },
		"Instance is not running.", null, undefined,
	]) {
		assert.equal(isInstanceRouteRejection(error), false, JSON.stringify(error?.message ?? error));
	}
});