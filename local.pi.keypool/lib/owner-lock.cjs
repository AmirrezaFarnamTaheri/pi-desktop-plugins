"use strict";

/**
 * The ownership-aware lock now lives in \`durable-file.cjs\`, which is byte-synced
 * across the plugins that ship a store, so every store gets the same protocol
 * instead of one plugin owning a private copy. This module keeps the historical
 * import path and re-exports it.
 */

module.exports = require("./durable-file.cjs");
