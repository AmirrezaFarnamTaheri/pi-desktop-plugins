//

let lastPanelProject = null;

/**
 *
 */
async function activeProject(pi) {
	const workspace = await pi.workspace.get();
	const path = workspace?.path;
	if (typeof path !== "string" || path === "") return null;
	const name = typeof workspace.name === "string" && workspace.name !== ""
		? workspace.name
		: (path.split(/[\\/]/).filter(Boolean).at(-1) ?? path);
	return { path, name };
}

/**
 */
async function panelProject(pi) {
	const active = await activeProject(pi);
	if (active) {
		lastPanelProject = active;
		return { ...active, stale: false };
	}
	return lastPanelProject ? { ...lastPanelProject, stale: true } : null;
}

function lastPanel() {
	return lastPanelProject;
}

function resetProjects() {
	lastPanelProject = null;
}

module.exports = { activeProject, lastPanel, panelProject, resetProjects };
