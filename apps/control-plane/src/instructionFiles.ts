/**
 * The target repo's instruction files. The system prompt tells the agent to read them, so they
 * change what it does as much as agent-config.json does. A run records a SHA-256 of each one it
 * found, next to `agentConfigHash`, so two runs with the same config but different instructions
 * can be told apart without resolving `commitSha` (docs/telemetry.md, `instructionFiles`).
 *
 * Only hashes: the content is untrusted target-repo text and can be large, and `commitSha` already
 * says where to find it.
 */

/** Paths at the repo root, in the order they're read. */
export const INSTRUCTION_FILE_PATHS = ["AGENTS.md", "CLAUDE.md"] as const;

/** Path -> lowercase hex SHA-256. A file that isn't there has no entry. */
export type InstructionFileHashes = Record<string, string>;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Hashes each instruction file `read` finds. `read` returns null for a missing file and throws on
 * a sandbox failure. The hash is of the UTF-8 content as /file/read returns it, so for a UTF-8
 * file under the read cap it equals `sha256sum` of the file.
 */
export async function hashInstructionFiles(read: (path: string) => Promise<string | null>): Promise<InstructionFileHashes> {
  const hashes: InstructionFileHashes = {};
  for (const path of INSTRUCTION_FILE_PATHS) {
    const content = await read(path);
    if (content !== null) hashes[path] = await sha256Hex(content);
  }
  return hashes;
}
