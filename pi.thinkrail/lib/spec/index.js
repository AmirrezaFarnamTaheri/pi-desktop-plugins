
const { availableEdgeKinds, buildGraph, LINK_KINDS, linkTargets } = require("./graph.js");
const {
	FIELD_ORDER,
	FIELDS,
	IDENTITY_FIELDS,
	isSpec,
	LIST_FIELDS,
	LIST_LINK_FIELDS,
	list,
	parseFile,
	REQUIRED_FIELDS,
	SINGLE_LINK_FIELDS,
	SPEC_STATUSES,
	SPEC_TYPES,
	scalar,
	serializeFrontmatter,
	updateFrontmatterText,
} = require("./parse.js");
const { DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT, graphSlice, grepSpecs, SLICE_DIRECTIONS } = require("./query.js");
const {
	IGNORED_DIRS,
	SPEC_FILE_EXTENSION,
	SpecIndex,
	resolvePathSegment,
	resolveSpecPath,
} = require("./store.js");
const { isValid, validateGraph } = require("./validate.js");

module.exports = {
	// graph
	buildGraph,
	availableEdgeKinds,
	LINK_KINDS,
	linkTargets,
	// parse
	FIELD_ORDER,
	FIELDS,
	IDENTITY_FIELDS,
	isSpec,
	LIST_FIELDS,
	LIST_LINK_FIELDS,
	list,
	parseFile,
	REQUIRED_FIELDS,
	SINGLE_LINK_FIELDS,
	SPEC_STATUSES,
	SPEC_TYPES,
	scalar,
	serializeFrontmatter,
	updateFrontmatterText,
	// query
	DEFAULT_GREP_LIMIT,
	MAX_GREP_LIMIT,
	graphSlice,
	grepSpecs,
	SLICE_DIRECTIONS,
	// store
	IGNORED_DIRS,
	SPEC_FILE_EXTENSION,
	SpecIndex,
	resolvePathSegment,
	resolveSpecPath,
	// validate
	isValid,
	validateGraph,
};
