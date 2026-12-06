//
//

let mutationTail = Promise.resolve();

// See architecture.md: the host offers overwrite only, so this serializes plugin mutations.
function serializeMutation(run) {
	const next = mutationTail.then(run, run);
	mutationTail = next.catch(() => {});
	return next;
}

function isMissing(error) {
	return error?.code === "ENOENT" || error?.code === "NOT_FOUND" || /^(?:ENOENT\b|(?:File|Path) not found:|File does not exist:)/.test(error?.message ?? "");
}

/**
 *
 */
function createFio(pi) {
	const fs = pi.fs;
	return {
		glob: (pattern) => fs.glob(pattern),
		stat: (rel) => fs.stat(rel),
		readText: (rel) => fs.readText(rel),
		writeText: (rel, content) => fs.writeText(rel, content),
		remove: (rel) => fs.remove(rel),
		list: async (rel) => {
			return fs.list(rel);
		},
		async writeIfAbsent(rel, content) {
			try {
				await fs.stat(rel);
				return false;
			} catch (error) {
				if (!isMissing(error)) throw error;
				await fs.writeText(rel, content);
				return true;
			}
		},
	};
}

module.exports = { createFio, isMissing, serializeMutation };
