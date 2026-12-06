
const { SPEC_TOOLS } = require("./spec-tools.js");

/**
 *
 */
function createTools() {
	return SPEC_TOOLS;
}

/**
 *
 */
function toolNames() {
	return SPEC_TOOLS.map((tool) => tool.name);
}

module.exports = { createTools, toolNames };
