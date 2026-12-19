// Test-only Node preload. Kill the real process at a specific boundary,
// or discard an actual HTTP response after the receiving service has acted.
const send = globalThis.fetch;
const fault = process.env.PROPOSER_TEST_FAULT;
const kill = () => process.kill(process.pid, "SIGKILL");
if (fault === "stdout") process.stdout.write = kill;
if (fault === "before-replacement") {
  // The SDK has committed the Verifier response but hasn't started the A2 transaction.
  const { pathToFileURL } = await import("node:url");
  const { ProposerStore } = await import(new URL("../proposer/store.js", pathToFileURL(process.argv[1])));
  ProposerStore.prototype.replaceAction = kill;
}
globalThis.fetch = async (url, init) => {
  if (fault === "before") kill();
  const result = await send(url, init);
  if (fault === "after") kill();
  if (
    (fault === "drop-action" && url.endsWith("/verifier/action")) ||
    (fault === "drop-registration" && url.endsWith("/coordination/workflow"))
  ) {
    await result.arrayBuffer();
    throw new TypeError("response lost");
  }
  return result;
};

if (fault === "skill-before" || fault === "skill-after") {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (!String(to).endsWith("/mpas-proposer-cli/SKILL.md")) return rename(from, to);
    if (fault === "skill-before") kill();
    const result = await rename(from, to);
    if (fault === "skill-after") kill();
    return result;
  };
  syncBuiltinESMExports();
}
