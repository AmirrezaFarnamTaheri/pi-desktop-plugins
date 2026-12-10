"use strict";

/**
 * Every user-visible string the plugin writes, in the app language.
 *
 * The scaffold headings matter twice: they are the prose a new spec starts with,
 * so they have to follow the app language like the toast does, and they are
 * written into a file the user keeps.
 */
const MESSAGES = {
	en: {
		specs: "Specs",
		toast: (shortcut, page) =>
			`ThinkRail lives in the work panel. Press ${shortcut}, then choose ThinkRail (${page}).`,
		scaffold: {
			"module-design": ["Responsibilities", "Boundaries"],
			"submodule-design": ["Responsibilities", "Boundaries"],
			"architecture-design": ["Drivers", "Decisions", "Invariants", "Out of scope"],
			"goal-and-requirements": ["Goals", "Scope"],
			"task-spec": ["Purpose", "Open questions"],
		},
	},
	"zh-CN": {
		specs: "Spec 图",
		toast: (shortcut, page) => `ThinkRail 在右侧工作面板里。按 ${shortcut}，再选 ThinkRail（${page}）。`,
		scaffold: {
			"module-design": ["职责", "边界"],
			"submodule-design": ["职责", "边界"],
			"architecture-design": ["驱动", "决策", "不变量", "范围之外"],
			"goal-and-requirements": ["目标", "范围"],
			"task-spec": ["目的", "待定项"],
		},
	},
};

const DEFAULT_LOCALE = "en";

let locale = DEFAULT_LOCALE;

/** Unknown locales fall back to English rather than throwing. */
function setLocale(next) {
	locale = typeof next === "string" && MESSAGES[next] ? next : DEFAULT_LOCALE;
	return locale;
}

function activeLocale() {
	return locale;
}

function messages() {
	return MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
}

module.exports = { DEFAULT_LOCALE, MESSAGES, activeLocale, messages, setLocale };
