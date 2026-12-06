//

function host() {
	if (!globalThis.pi) {
		throw new Error("thinkrail: the PI-Desktop host API (global `pi`) is not available");
	}
	return globalThis.pi;
}

module.exports = { host };
