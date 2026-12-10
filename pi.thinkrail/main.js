"use strict";

/**
 *
 *
 *
 *
 *
 *
 */

const { host } = require("./lib/host.js");
const { createTools, toolNames } = require("./lib/tools/index.js");
const { indexStatus, onPanelInvoke } = require("./lib/panel.js");
const { resetProjects } = require("./lib/project.js");

const VIEW_ID = "thinkrail";

const COMMANDS = [
	{
		id: "thinkrail.open",
		title: "ThinkRail: Open",
		keywords: ["thinkrail", "spec", "规格"],
		category: "Developer",
		view: "specs",
	},
	{
		id: "thinkrail.openSpecs",
		title: "ThinkRail: Open Specs",
		keywords: ["thinkrail", "spec", "graph", "图", "规格"],
		category: "Developer",
		view: "specs",
	},
];

const WORK_PANEL_SHORTCUT = "Mod+J";

const TOOL_NAMES = toolNames();

const MESSAGES = {
	en: {
		specs: "Specs",
		toast: (page) =>
			`ThinkRail lives in the work panel. Press ${WORK_PANEL_SHORTCUT}, then choose ThinkRail (${page}).`,
	},
	"zh-CN": {
		specs: "Spec 图",
		toast: (page) => `ThinkRail 在右侧工作面板里。按 ${WORK_PANEL_SHORTCUT}，再选 ThinkRail（${page}）。`,
	},
};

let hint = { token: 0, view: "specs" };
let locale = "en";

async function onLoad() {
	const pi = host();
	locale = await readLocale(pi);
	registerTools(pi);
	registerCommands(pi);
}

async function readLocale(pi) {
	try {
		const value = await pi.app?.getLocale?.();
		if (typeof value === "string" && MESSAGES[value]) return value;
	} catch {
	}
	return "en";
}

function registerTools(pi) {
	for (const tool of createTools()) {
		pi.agent.registerTool(tool).catch((error) => {
			console.warn(`[thinkrail] could not register tool ${tool.name}: ${error?.message ?? error}`);
		});
	}
}

function registerCommands(pi) {
	for (const command of COMMANDS) {
		pi.commands
			.register({
				id: command.id,
				title: command.title,
				keywords: command.keywords,
				category: command.category,
				run: () => announce(pi, command.view),
			})
			.catch((error) => {
				console.warn(`[thinkrail] could not register command ${command.id}: ${error?.message ?? error}`);
			});
	}
}

async function announce(pi, view) {
	hint = { token: hint.token + 1, view };
	const strings = MESSAGES[locale] ?? MESSAGES.en;
	const page = strings.specs;
	console.log(`[thinkrail] ${VIEW_ID}/${view} requested`);
	try {
		await pi.ui.showToast(strings.toast(page), "info");
	} catch (error) {
		// `notify` is declared in the manifest; if the host still refuses, say so instead of hiding it.
		console.warn(`[thinkrail] could not announce ${VIEW_ID}/${view}: ${error?.message ?? error}`);
	}
}

async function onUnload() {
	const pi = host();
	for (const command of COMMANDS) {
		await pi.commands.unregister(command.id).catch(() => {});
	}
	for (const name of TOOL_NAMES) {
		await pi.agent.unregisterTool(name).catch(() => {});
	}
}

/**
 *
 */
async function onPanelInvokeWithHint(channel, payload) {
	if (channel === "hint") return { ok: true, ...hint, ...await indexStatus() };
	return onPanelInvoke(channel, payload);
}

module.exports = {
	onLoad,
	onUnload,
	onPanelInvoke: onPanelInvokeWithHint,
	__test: {
		COMMANDS,
		TOOL_NAMES,
		VIEW_ID,
		panelInvoke: onPanelInvoke,
		resetProjectMemory: resetProjects,
		hint: () => ({ ...hint }),
		resetHint: () => {
			hint = { token: 0, view: "specs" };
			locale = "en";
		},
	},
};
