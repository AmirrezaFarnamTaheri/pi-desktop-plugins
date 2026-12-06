'use strict';
const { pathToFileURL } = require('node:url');

async function simulate(input) {
  const hooks = new Map(), toolNames = [];
  const mock = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    registerTool(tool) { if (tool?.name) toolNames.push(tool.name); },
    registerCommand() {}, sendMessage() {},
  };
  const imported = await import(pathToFileURL(input.extension).href);
  const init = imported.default?.default || imported.default;
  if (typeof init !== 'function') throw new Error('Extension does not export a registration function');
  await init(mock);
  const ctx = { cwd: input.workspace, sessionId: input.sessionId };
  const result = { eventsRegistered: [...hooks.keys()], toolsRegistered: toolNames, isolated: true };
  const dispatch = async (name, payload) => {
    const outputs = [];
    for (const fn of hooks.get(name) || []) {
      const value = await fn(payload, ctx);
      if (value !== undefined) outputs.push(value);
    }
    return outputs;
  };
  if (['all', 'before_agent_start'].includes(input.hook)) {
    const promptSections = {};
    const outputs = await dispatch('before_agent_start', { systemPrompt: input.systemPrompt, promptSections, systemPromptOptions: { sections: promptSections } });
    result.beforeAgentStartResult = outputs.at(-1) ?? null;
    result.promptSections = promptSections;
  }
  if (['all', 'tool_call', 'agent_end'].includes(input.hook)) {
    await dispatch('agent_start', {});
    const history = [];
    for (const [index, call] of input.calls.entries()) {
      const event = { toolName: call.toolName, input: call.input || {}, toolCallId: 'sim-' + index };
      const decisions = await dispatch('tool_call', event);
      const blocked = decisions.some((d) => Boolean(d?.block));
      const entry = { toolName: call.toolName, blocked, decisions };
      // Never execute the requested tool. Only deliver caller-supplied results.
      if (!blocked && Object.hasOwn(call, 'result')) {
        entry.resultDecisions = await dispatch('tool_result', { ...event, result: call.result, content: call.result, isError: call.isError === true });
      }
      history.push(entry);
    }
    result.toolCallResult = history.at(-1) ?? null;
    result.toolCallHistory = history;
  }
  if (['all', 'agent_end'].includes(input.hook)) {
    result.agentEndResult = { invoked: (hooks.get('agent_end') || []).length, outputs: await dispatch('agent_end', { messages: input.messages }) };
  }
  return result;
}

process.once('message', async (input) => {
  let response;
  try { response = { result: await simulate(input) }; }
  catch (error) { response = { error: error instanceof Error ? error.message : String(error) }; }
  process.send(response, () => process.exit(response.error ? 1 : 0));
});
