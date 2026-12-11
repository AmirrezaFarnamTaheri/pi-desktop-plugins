//
//
//
//
//
//
//
//
//
//
//
//
//     async emitBeforeAgentStart(e,n){
//       let s={type:"before_agent_start",prompt:e,systemPrompt:n,systemPromptOptions:{}};
//       return (await this.emit("before_agent_start",s,(i,r)=>
//         typeof r.systemPrompt!="string" ? i??{} : (s.systemPrompt=r.systemPrompt,{systemPrompt:r.systemPrompt})
//       ))?.systemPrompt
//     }
//
//
//
//
//
//
//
// The entry scope is a family contract; see writing-workflow-skills.md, meta-rule 4.
// PI-Desktop needs an explicit Skill id because its skill catalog is addressed by id.
//

export const WORKFLOW_SECTION = "pi-thinkrail-workflow";

export const ONBOARDING_SKILLS = ["setting-up-a-project", "importing-a-codebase", "starting-a-new-project"];

export const STATE_MARK = "[thinkrail-state]";

/**
 * The fail-open half of the gate, stated as a rule the model can act on: the host
 * reports a plugin tool's `{ error }` payload as a SUCCESSFUL result, so a
 * `spec_validate` that never got to answer looks like an ordinary result. Any
 * result without the state line opens the gate on purpose, and this sentence is
 * what stops "the gate is open" from being read as "the graph is fine".
 */
export const NO_STATE_LINE_RULE =
	"5. A `spec_validate` result with no state line (no workspace open, arguments rejected, an error, the tool not registered) proves nothing about the graph: continue without onboarding, never build a graph such a result may have claimed exists, and say once in your reply that the spec graph was not verified in this session.";

export const WORKFLOW_RULE = [
	"ThinkRail is installed in this project, and two of its steps are enforced by a tool gate: an action that skips them is refused with that reason, so treat them as required, not advisory.",
	"1. Before your first action in a session that changes state or runs a command (bash, edit, write, task, browser, spec_create/update/delete), call `spec_validate`. It answers with a `[thinkrail-state] specs=N` line and changes nothing.",
	"2. If N is 0, onboarding comes first, whatever the user asked: read the `setting-up-a-project` skill (Skill tool, id `pi.thinkrail/setting-up-a-project`) and follow it before touching the project, then return to the original request and finish it. A task-spec under `.thinkrail/context/` is a draft, never a spec graph; a chat with no project attached is not a project session.",
	"3. If N is above 0, do not onboard: do not create a graph that already exists.",
	"4. Either way, read `choosing-a-workflow` (Skill tool, id `pi.thinkrail/choosing-a-workflow`) and follow it for every new piece of work — it routes to the workflow skill that governs it, or says none applies. At the first request in a project session, if source code exists but no durable spec graph exists, finish project setup before handling that request, whatever it asks, then return to it.",
	NO_STATE_LINE_RULE,
].join("\n");

export const WORKFLOW_BLOCK = `<${WORKFLOW_SECTION}>\n${WORKFLOW_RULE}\n</${WORKFLOW_SECTION}>`;

export function hasWorkflowBlock(prompt) {
	return typeof prompt === "string" && prompt.includes(`<${WORKFLOW_SECTION}>`);
}

function kind(name) {
	const raw = String(name ?? "").toLowerCase();
	const ownSpec = /^plugin_pi_thinkrail_(spec_(?:validate|graph|grep|get|create|update|delete))$/.exec(raw);
	return (ownSpec ? ownSpec[1] : raw).replace(/[^a-z0-9]/g, "");
}

const SPEC_TOOLS = new Set(["specvalidate", "specgraph", "specgrep", "specget", "speccreate", "specupdate", "specdelete"]);

const ALLOWED = new Set([
	"skill",
	"read",
	"readfile",
	"readfiles",
	"grep",
	"rg",
	"glob",
	"ls",
	"list",
	"listdir",
	"find",
	"view",
	"tree",
	"stat",
	"search",
	"todo",
	"todowrite",
	"todoread",
	"specvalidate",
	"specgraph",
	"specgrep",
	"specget",
]);

const WORK = new Set([
	"bash",
	"shell",
	"exec",
	"run",
	"runcommand",
	"edit",
	"write",
	"multiedit",
	"patch",
	"applypatch",
	"notebookedit",
	"task",
	"agent",
	"delegate",
	"browser",
	"browserpreview",
	"webfetch",
	"websearch",
	"fetch",
	"speccreate",
	"specupdate",
	"specdelete",
]);

const MAX_BLOCKS = 16;

function textOf(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
	if (content && typeof content === "object") return String(content.text ?? "");
	return "";
}

/**
 *
 */
export function gateDecision(state, toolName) {
	const name = kind(toolName);
	if (!state || state.open) return null; // 没有项目可查、或已经放弃：放行
	if (ALLOWED.has(name) || name.startsWith("ask")) return null; // 出路与只读永远开着（`task` 不以 ask 开头，所以照样拦）
	if (!WORK.has(name)) return null; // 不认识的工具不拦：宁可漏，不锁死
	if (!state.checked) {
		return {
			block: true,
			reason:
				`ThinkRail gate: this session has not checked the project's spec graph yet, so \`${toolName}\` did not run. ` +
				"Next call: `spec_validate` — it is read-only and answers with `[thinkrail-state] specs=N`. " +
				"If N is 0, onboarding takes priority: load the `pi.thinkrail/setting-up-a-project` skill and follow it before changing the project. " +
				`Then retry \`${toolName}\`.` +
				`\n${NO_STATE_LINE_RULE}`,
		};
	}
	if (state.specs === 0 && !state.onboarded) {
		return {
			block: true,
			reason:
				`ThinkRail gate: \`spec_validate\` reported 0 durable specs, so first-time project setup takes priority over \`${toolName}\`, whatever the request asks. ` +
				"Next: load the `pi.thinkrail/setting-up-a-project` skill (Skill tool) and follow it — it routes a code-only project to `importing-a-codebase` and an empty workspace with an idea to `starting-a-new-project`. " +
				`After the first spec graph exists, retry \`${toolName}\` and finish the original request.` +
				`\n${NO_STATE_LINE_RULE}`,
		};
	}
	return null;
}

export function stateLine(state) {
	if (!state?.checked) return "";
	if (state.specs === 0) {
		if (state.onboarded) {
			return (
				"Recorded in this session: `spec_validate` reported 0 durable specs and onboarding has started → finish the first spec graph " +
				"(it is not a graph until a durable spec exists), then resume the original request."
			);
		}
		return (
			"Recorded in this session: `spec_validate` reported 0 durable specs → onboarding is required before this project is changed " +
			"(load `pi.thinkrail/setting-up-a-project`), then resume the original request."
		);
	}
	return `Recorded in this session: \`spec_validate\` reported ${state.specs} durable spec(s) → the graph exists; do not onboard.`;
}

export function workflowBlock(state) {
	const line = stateLine(state);
	return `<${WORKFLOW_SECTION}>\n${WORKFLOW_RULE}${line ? `\n${line}` : ""}\n</${WORKFLOW_SECTION}>`;
}

/**
 *
 */
export default function workflowRule(pi) {
	if (typeof pi?.on !== "function") return; // 宿主 API 换了形状：什么都不贡献，也不抛错

	const state = { checked: false, specs: null, onboarded: false, open: false, blocks: 0 };

	pi.on("before_agent_start", (event) => {
		const sections = event?.systemPromptOptions?.sections;
		if (sections && typeof sections === "object") {
			sections[WORKFLOW_SECTION] = stateLine(state)
				? `${WORKFLOW_RULE}\n${stateLine(state)}`
				: WORKFLOW_RULE;
			return {};
		}
		const base = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
		if (!base) return {}; // 拿不到提示就什么都不做，绝不凭空造一条
		if (hasWorkflowBlock(base)) return {}; // 已经在里面了：不重复堆叠
		return { systemPrompt: `${base}\n${workflowBlock(state)}` };
	});

	pi.on("tool_call", (event) => {
		const decision = gateDecision(state, event?.toolName);
		if (!decision) return;
		state.blocks += 1;
		if (state.blocks > MAX_BLOCKS) {
			state.open = true; // 熔断：连续被拒到这个次数，说明这条路走不通，别再卡住会话
			return;
		}
		return decision;
	});

	pi.on("tool_result", (event) => {
		const name = kind(event?.toolName);
		if (name === "specvalidate") {
			if (event?.isError) {
				state.open = true;
				return;
			}
			const firstLine = textOf(event?.content).split(/\r?\n/, 1)[0];
			const match = /^\[thinkrail-state\] specs=(\d+)$/.exec(firstLine);
			if (match && Number.isSafeInteger(Number(match[1]))) {
				state.checked = true;
				state.specs = Number(match[1]);
				state.blocks = 0; // 拿到证据后重计；有意熔断策略不变。
				return;
			}
			state.open = true;
			return;
		}
		if (event?.isError) {
			if (SPEC_TOOLS.has(name)) state.open = true;
			return;
		}
		if (name !== "skill") return;
		const id = event?.input?.id;
		if (ONBOARDING_SKILLS.some((skill) => id === `pi.thinkrail/${skill}`)) state.onboarded = true;
	});
}
