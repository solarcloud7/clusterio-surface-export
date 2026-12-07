// requires: configured test cluster with test-v3
// produces: independent entity configuration assertions across one transfer
// does not: replace cargo or failure-path fixtures
import { runFixture } from "../lib/run-fixture.mjs";
import { createCase } from "./case.mjs";
import { createSettingsCase } from "./settings-case.mjs";

await runFixture("cfgattr", [createCase, createSettingsCase]);
