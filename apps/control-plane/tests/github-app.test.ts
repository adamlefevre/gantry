import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { createAppJwt, importAppPrivateKey } from "../src/githubApp";
import { verifySignature, webhookTaskId } from "../src/webhook";
import { branchName, noMentions } from "../src/pullRequest";
import {
  collectWorkspaceChanges,
  HEAD_COMMAND,
  NUMSTAT_COMMAND,
  parseBinaryPaths,
  parseRawDiff,
  RAW_DIFF_COMMAND,
  refusedPathReason,
  type WorkspaceReader,
} from "../src/workspaceChanges";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function decode(jwt: string) {
  const [h, p, s] = jwt.split(".");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString()),
    payload: JSON.parse(Buffer.from(p, "base64url").toString()),
    valid: crypto.verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, "base64url")),
  };
}

describe("GitHub App JWT", () => {
  it("signs an RS256 JWT with the PKCS#1 key GitHub generates", async () => {
    const now = new Date("2026-11-29T03:00:00Z");
    const { header, payload, valid } = decode(await createAppJwt("12345", PKCS1, now));
    expect(valid).toBe(true);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    const t = Math.floor(now.getTime() / 1000);
    expect(payload).toEqual({ iss: "12345", iat: t - 60, exp: t + 480 });
  });

  it("takes the same key as PKCS#8, and with its newlines escaped", async () => {
    expect(decode(await createAppJwt("1", PKCS8)).valid).toBe(true);
    expect(decode(await createAppJwt("1", PKCS1.replace(/\n/g, "\\n"))).valid).toBe(true);
  });

  it("refuses something that isn't an RSA private key", async () => {
    await expect(importAppPrivateKey("not a key")).rejects.toThrow(/isn't a PEM private key/);
    const pub = publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(importAppPrivateKey(pub)).rejects.toThrow(/PUBLIC KEY, not an RSA private key/);
  });
});

describe("Webhook signature", () => {
  const secret = "s3cret";
  const body = new TextEncoder().encode('{"action":"labeled"}');
  const sign = (b: Uint8Array, k = secret) => "sha256=" + crypto.createHmac("sha256", k).update(b).digest("hex");

  it("accepts GitHub's signature and nothing else", async () => {
    expect(await verifySignature(secret, body, sign(body))).toBe(true);
    expect(await verifySignature(secret, body, sign(body).toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
    expect(await verifySignature(secret, body, sign(body, "other"))).toBe(false);
    expect(await verifySignature(secret, new TextEncoder().encode("{}"), sign(body))).toBe(false);
    expect(await verifySignature(secret, body, null)).toBe(false);
    expect(await verifySignature(secret, body, "sha1=" + "0".repeat(40))).toBe(false);
    expect(await verifySignature(secret, body, "sha256=abc")).toBe(false);
  });

  it("gives one task ID per issue", () => {
    expect(webhookTaskId("AdamLefevre", "Gantry-Lakehouse", 3)).toBe("gh-adamlefevre-gantry-lakehouse-3");
  });
});

describe("PR text", () => {
  it("names a fresh branch per run", () => {
    expect(branchName(12, new Date("2026-11-29T02:55:12.345Z"))).toBe("gantry/issue-12-20261129t025512");
  });
  it("keeps @-mentions from pinging anyone", () => {
    expect(noMentions("cc @octocat and me@example.com, @ alone")).toBe("cc @​octocat and me@​example.com, @ alone");
  });
});

describe("Workspace changes", () => {
  it("parses git's raw diff and numstat", () => {
    const raw = [
      ":100644 100755 7898192 0000000 M\ta.txt",
      ":100644 000000 6178079 0000000 D\tb.txt",
      ":000000 100644 0000000 0000000 A\tnew file.txt",
      ':000000 100644 0000000 0000000 A\t"tab\\there"',
      "",
    ].join("\n");
    const { entries, problems } = parseRawDiff(raw);
    expect(entries).toEqual([
      { path: "a.txt", status: "M", mode: "100755" },
      { path: "b.txt", status: "D", mode: "100644" },
      { path: "new file.txt", status: "A", mode: "100644" },
    ]);
    expect(problems).toEqual([expect.stringMatching(/characters Gantry won't commit/)]);
    expect(parseBinaryPaths("1\t0\ta.txt\n-\t-\tlogo.png\n")).toEqual(new Set(["logo.png"]));
  });

  it.each([
    [".github/workflows/ci.yml", /workflows/],
    [".git/config", /inside .git/],
    ["../escape", /plain relative/],
    ["/etc/passwd", /plain relative/],
    ["a//b", /plain relative/],
  ])("refuses %s", (path, reason) => {
    expect(refusedPathReason(path)).toMatch(reason);
  });

  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  function reader(raw: string, files: Record<string, string>, extra: Partial<Record<string, string>> = {}): WorkspaceReader {
    return {
      exec: async (command) => {
        if (command === HEAD_COMMAND) return { exit_code: 0, stdout: (extra.head ?? COMMIT) + "\n", stderr: "" };
        if (command === RAW_DIFF_COMMAND) return { exit_code: 0, stdout: raw, stderr: "" };
        if (command === NUMSTAT_COMMAND) return { exit_code: 0, stdout: extra.numstat ?? "", stderr: "" };
        throw new Error(`unexpected command ${command}`);
      },
      readFile: async (path) =>
        path in files ? { content: files[path], truncated: path === "big.txt" } : null,
    };
  }

  it("reads added, modified and deleted files", async () => {
    const raw = [
      ":100644 100644 1111111 0000000 M\tsrc/a.py",
      ":000000 100755 0000000 0000000 A\tscripts/run.sh",
      ":100644 000000 1111111 0000000 D\told.txt",
    ].join("\n");
    const changes = await collectWorkspaceChanges(reader(raw, { "src/a.py": "A = 2\n", "scripts/run.sh": "#!/bin/sh\n" }), COMMIT);
    expect(changes.problems).toEqual([]);
    expect(changes.files).toEqual([
      { path: "src/a.py", status: "modified", mode: "100644", content: "A = 2\n" },
      { path: "scripts/run.sh", status: "added", mode: "100755", content: "#!/bin/sh\n" },
      { path: "old.txt", status: "deleted" },
    ]);
  });

  it("reports what it can't commit instead of leaving it out", async () => {
    const raw = [
      ":000000 120000 0000000 0000000 A\tlink",
      ":000000 160000 0000000 0000000 A\tvendor/lib",
      ":000000 100644 0000000 0000000 A\tlogo.png",
      ":000000 100644 0000000 0000000 A\tbig.txt",
      ":000000 100644 0000000 0000000 A\tlatin1.txt",
      ":100644 100644 1111111 0000000 M\t.github/workflows/ci.yml",
      ":100644 120000 1111111 0000000 T\tswapped",
    ].join("\n");
    const changes = await collectWorkspaceChanges(
      reader(raw, { "big.txt": "x", "latin1.txt": "caf�" }, { numstat: "-\t-\tlogo.png\n" }),
      COMMIT
    );
    expect(changes.files).toEqual([]);
    expect(changes.problems).toEqual([
      "link: Gantry doesn't commit symlinks",
      "vendor/lib: Gantry doesn't change submodules",
      "logo.png: Gantry doesn't commit binary files",
      "big.txt: the file is larger than the sandbox will read (1 MiB)",
      "latin1.txt: the file isn't valid UTF-8 text",
      ".github/workflows/ci.yml: Gantry doesn't change GitHub Actions workflows",
      "swapped: change type T isn't supported",
    ]);
  });

  it("refuses a checkout the agent committed to", async () => {
    const changes = await collectWorkspaceChanges(reader("", {}, { head: "f".repeat(40) }), COMMIT);
    expect(changes.problems).toEqual([expect.stringMatching(/made its own git commits/)]);
  });
});
