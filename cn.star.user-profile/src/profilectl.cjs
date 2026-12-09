"use strict";

const store = require("./memory-store.js");

/** Local owner command, not an agent tool or a remote export destination.
 * Disabling injection never removes the owner's ability to inspect or delete.
 */
function run(args, root = store.defaultRoot()) {
  const [action, target, entryId, revision] = args;
  const config = store.loadConfig(root);
  if (action === "export" && args.length === 1) {
    const user = store.inspect(root, "user", config);
    const memory = store.inspect(root, "memory", config);
    return { success: user.success && memory.success, version: 1, stores: { user, memory }, redacted: true };
  }
  if (!["user", "memory"].includes(target)) return { success: false, error: "Target must be user or memory." };
  if (action === "inspect" && args.length === 2) return store.inspect(root, target, config);
  if (action === "remove" && args.length === 4 && entryId && revision) {
    return store.applyAction(root, { ...config, enabled: true, userProfileEnabled: true, memoryEnabled: true }, {
      action: "remove", target, entry_id: entryId, expected_revision: revision,
    });
  }
  return { success: false, error: "Usage: node profilectl.cjs inspect user|memory | export | remove user|memory ENTRY_ID REVISION" };
}
if (require.main === module) {
  const result = run(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.success) process.exitCode = 1;
}
module.exports = { run };
