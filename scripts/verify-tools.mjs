import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  mkdir,
  rename,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { removeTemporary, cargoExecutable } from "./release-support.mjs";

import {
  hostTarget,
  toolManifest,
  compilerEnvironment,
} from "./toolchain-target.mjs";

const host = hostTarget();
const root = fileURLToPath(new URL("../", import.meta.url));
const packageArgument = process.argv.indexOf("--package");
const packaged =
  packageArgument < 0 ? undefined : process.argv[packageArgument + 1];
if (packageArgument >= 0 && !packaged)
  throw new Error("--package requires an extracted release directory");
const binaries = path.join(root, "src-tauri/binaries");
const tool = (name) =>
  packaged
    ? path.join(packaged, `${name}${host.suffix}`)
    : path.join(binaries, `${name}-${host.target}${host.suffix}`);
const pins = await toolManifest(root);
const compilerPin = pins.tools.find((item) => item.name === "pawncc");
const compiler = path.join(
  packaged ?? binaries,
  `${packaged ? "binaries/" : ""}${compilerPin.destination}`
);
const workspace = await mkdtemp(path.join(tmpdir(), "ompide "));
const bridgePath = await cargoExecutable({
  profile: "debug",
  target: pins.target,
  binary: `pawn-lsp-bridge${host.suffix}`,
});
const versions = Object.fromEntries(
  pins.tools.map((tool) => [tool.name, tool.version])
);
const evidence = {
  pawnlsp: versions.pawnlsp,
  compiler: versions.pawncc,
  checks: [],
};

function compile(workspace, expected) {
  const artifact = path.join(workspace, "main.amx");
  const result = spawnSync(
    compiler,
    [
      path.join(workspace, "main.pwn"),
      "-D" + workspace,
      "-i" + workspace,
      "-o" + artifact,
    ],
    {
      cwd: workspace,
      env: compilerEnvironment(compiler),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    }
  );
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return result;
}

function position(text, offset) {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length - 1, character: before.at(-1).length };
}

function fileUri(file) {
  // Match the frontend's protocolUri and Go's spelling of this unreserved character.
  return pathToFileURL(file).href.replaceAll("%7E", "~");
}

async function verifyLsp(workspace, includeDirectory = workspace, buildName) {
  const child = spawn(bridgePath, [tool("pawnlsp"), workspace], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const errors = [];
  let id = 0;
  let closeResolve;
  const closed = new Promise((resolve) => {
    closeResolve = resolve;
  });
  const protocolClosed = new Promise((resolve) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = JSON.parse(line);
      if (event.kind === "message") {
        const message = JSON.parse(event.body);
        if (message.method && message.id !== undefined) {
          // Handle standard server-to-client requests without inventing Pawn semantics.
          notifyResponse(
            message.id,
            message.method === "workspace/configuration" ? [] : null
          );
        } else if (message.id !== undefined) {
          const request = pending.get(message.id);
          if (!request) return;
          pending.delete(message.id);
          clearTimeout(request.timeout);
          if (message.error)
            request.reject(new Error(JSON.stringify(message.error)));
          else request.resolve(message.result);
        }
      } else if (event.kind === "error") errors.push(event.body);
      else if (event.kind === "closed") resolve();
    });
  });
  child.stderr.on("data", (data) => errors.push(data.toString()));
  child.on("error", (error) => {
    errors.push(error.message);
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
  });
  child.on("close", (code) => closeResolve(code));
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
  const notifyResponse = (requestId, result) =>
    send({ jsonrpc: "2.0", id: requestId, result });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const requestId = ++id;
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timeout: ${method}\n${errors.join("\n")}`));
      }, 15_000);
      pending.set(requestId, { resolve, reject, timeout });
      send({ jsonrpc: "2.0", id: requestId, method, params });
    });
  try {
    const uri = fileUri(path.join(workspace, "main.pwn"));
    let source = (await readFile(path.join(workspace, "main.pwn"), "utf8"))
      .replace("new result", "/* 🦀 */ new result")
      .replace(/\r?\n/g, "\r\n");
    const initialized = await request("initialize", {
      processId: process.pid,
      rootUri: fileUri(workspace),
      initializationOptions: buildName
        ? { buildRoot: workspace, buildName }
        : undefined,
      workspaceFolders: [
        { uri: fileUri(workspace), name: path.basename(workspace) },
      ],
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: { synchronization: { didSave: true }, diagnostic: {} },
      },
    });
    assert.equal(initialized.capabilities.textDocumentSync, 2);
    assert.equal(
      initialized.capabilities.positionEncoding ?? "utf-16",
      "utf-16"
    );
    evidence.capabilities = initialized.capabilities;
    notify("initialized", {});
    notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "pawn", version: 1, text: source },
    });
    const at = position(source, source.indexOf("Add(1") + 2);
    const completions = await request("textDocument/completion", {
      textDocument: { uri },
      position: at,
    });
    assert.ok(
      (Array.isArray(completions) ? completions : completions.items).some(
        (item) => item.label === "Add"
      ),
      JSON.stringify(completions)
    );
    const definitions = await request("textDocument/definition", {
      textDocument: { uri },
      position: at,
    });
    // Node escapes '~' as %7E; Go leaves it literal. Compare the actual files,
    // including Windows short-path aliases, rather than serialized URI spelling.
    const definitionPaths = await Promise.all(
      (Array.isArray(definitions) ? definitions : [definitions]).map(
        async (location) => {
          const target = location?.uri ?? location?.targetUri;
          return target ? realpath(fileURLToPath(target)) : undefined;
        }
      )
    );
    const expectedDefinition = await realpath(
      path.join(includeDirectory, "math.inc")
    );
    assert.ok(
      definitionPaths.includes(expectedDefinition),
      JSON.stringify({ expectedDefinition, definitions })
    );
    const formatting = await request("textDocument/formatting", {
      textDocument: { uri },
      options: { tabSize: 4, insertSpaces: true },
    });
    assert.ok(Array.isArray(formatting));
    const includeUri = fileUri(path.join(includeDirectory, "math.inc"));
    notify("textDocument/didOpen", {
      textDocument: {
        uri: includeUri,
        languageId: "pawn",
        version: 1,
        text: await readFile(path.join(includeDirectory, "math.inc"), "utf8"),
      },
    });
    notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 2 }] });
    await rename(
      path.join(workspace, "main.pwn"),
      path.join(workspace, "moved.pwn")
    );
    notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 2 }] });
    await request("textDocument/diagnostic", { textDocument: { uri } });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(
          path.join(workspace, "moved.pwn"),
          path.join(workspace, "main.pwn")
        );
        break;
      } catch (error) {
        if (attempt >= 10 || !["EBUSY", "EPERM"].includes(error.code))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 2 }] });
    // Sequential incremental edits use UTF-16 positions and CRLF, including a surrogate pair.
    const header = "// 🦀 فارسی\r\n";
    source = header + source;
    const replaceAt = source.indexOf("Add(1");
    notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [
        {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
          },
          text: header,
        },
        {
          range: {
            start: { line: 0, character: 3 },
            end: { line: 0, character: 5 },
          },
          text: "😀",
        },
        {
          range: {
            start: position(source, replaceAt),
            end: position(source, replaceAt + "Add(1, 2)".length),
          },
          text: "Add( 1 )",
        },
      ],
    });
    source = source.replace("🦀", "😀").replace("Add(1, 2)", "Add( 1 )");
    // pawnlsp can initially return analysis-only diagnostics while lint finishes in the background.
    let diagnostics;
    const deadline = Date.now() + 5000;
    do {
      diagnostics = await request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      if (
        diagnostics.items.some(
          (item) => item.code === "pawn-analysis:sema/argument-count"
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.ok(
      diagnostics.items.some(
        (item) => item.code === "pawn-analysis:sema/argument-count"
      ),
      JSON.stringify(diagnostics)
    );
    const changedFormatting = await request("textDocument/formatting", {
      textDocument: { uri },
      options: { tabSize: 4, insertSpaces: true },
    });
    assert.ok(
      changedFormatting.some(
        (edit) =>
          edit.newText.includes("😀 فارسی") && edit.newText.includes("Add(1)")
      ),
      JSON.stringify(changedFormatting)
    );
    evidence.diagnostics = diagnostics.items;
    const invalidSource = source;
    const validSource = source.replace("Add( 1 )", "Add( 1, 2 )");
    let version = 2;
    for (const fullRange of [false, true]) {
      for (const invalid of [false, true, false]) {
        const change = { text: invalid ? invalidSource : validSource };
        if (fullRange)
          change.range = {
            start: { line: 0, character: 0 },
            end: position(source, source.length),
          };
        source = change.text;
        notify("textDocument/didChange", {
          textDocument: { uri, version: ++version },
          contentChanges: [change],
        });
        const refreshDeadline = Date.now() + 5000;
        do {
          diagnostics = await request("textDocument/diagnostic", {
            textDocument: { uri },
          });
          if (
            diagnostics.items.some(
              (item) => item.code === "pawn-analysis:sema/argument-count"
            ) === invalid
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        } while (Date.now() < refreshDeadline);
        assert.equal(
          diagnostics.items.some(
            (item) => item.code === "pawn-analysis:sema/argument-count"
          ),
          invalid,
          JSON.stringify(diagnostics)
        );
      }
    }
    evidence.checks.push(
      "Repeated full-text and full-range entry edits publish and clear real argument-count diagnostics with both project files open."
    );
    const validStyleSource = source;
    for (const invalid of [true, false]) {
      source = invalid
        ? validStyleSource.replace(
            "ApplyStyle(Text:0, STYLE:2)",
            "ApplyStyle(Text:0)"
          )
        : validStyleSource;
      notify("textDocument/didChange", {
        textDocument: { uri, version: ++version },
        contentChanges: [{ text: source }],
      });
      const deadline = Date.now() + 5000;
      do {
        diagnostics = await request("textDocument/diagnostic", {
          textDocument: { uri },
        });
        if (
          diagnostics.items.some(
            (item) => item.code === "pawn-analysis:sema/argument-count"
          ) === invalid
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      const arity = diagnostics.items.filter(
        (item) => item.code === "pawn-analysis:sema/argument-count"
      );
      assert.equal(arity.length, invalid ? 1 : 0, JSON.stringify(diagnostics));
      if (invalid)
        assert.equal(
          arity[0].message,
          '"ApplyStyle" expects 2 arguments, got 1'
        );
    }
    evidence.checks.push(
      "Macro-tagged native signatures accept valid arguments, report the correct count for invalid calls, and clear the diagnostic after correction."
    );
    assert.ok(
      diagnostics.items.every(
        (item) => !item.message.includes("argument 2 to ApplyStyle")
      ),
      JSON.stringify(diagnostics)
    );
    // The valid STYLE alias should be clean. Deliberately pass a different
    // tag so we can wait for a real lint finding before checking the alias.
    source = source.replace(
      "ApplyStyle(Text:0, STYLE:2)",
      "ApplyStyle(Text:0, Other:2)"
    );
    source += "\r\nstock original() { return 1; }\r\nLink:alias->original;\r\n";
    const [major, minor, build] = versions.pawncc.split(".").map(Number);
    source += [
      "#if defined DISABLED_IN_THIS_BUILD",
      "#include <missing_disabled_header>",
      "#endif",
      ...(buildName
        ? ["#if !defined SDK_BUILD", "#error Wrong build", "#endif"]
        : []),
      `#if !defined __PawnBuild || __PawnBuild != ${build} || __Pawn != ${major * 256 + minor}`,
      "#error Incorrect compiler version constants",
      "#endif",
      "#define init[%0] forward init_%0(); public init_%0()",
      "#define emit%0\\32;%1; Add%0(%1, 1);",
      "init[fixture] { emit 2; }",
      "",
    ].join("\r\n");
    notify("textDocument/didChange", {
      textDocument: { uri, version: ++version },
      contentChanges: [{ text: source }],
    });
    const lintDeadline = Date.now() + 5000;
    const expectedLint = (item) =>
      item.source === "pawnlint" &&
      item.code === "argument-tag-mismatch" &&
      item.message.includes("argument 2 to ApplyStyle") &&
      item.message.includes("Other");
    do {
      diagnostics = await request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      if (diagnostics.items.some(expectedLint)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < lintDeadline);
    assert.ok(
      diagnostics.items.some(expectedLint),
      JSON.stringify(diagnostics)
    );
    assert.ok(
      diagnostics.items.every(
        (item) =>
          item.code !== "parse-error" &&
          item.code !== "missing-include" &&
          item.code !== "ambiguous-include" &&
          !item.code?.startsWith("pawn-parser:") &&
          !item.code?.startsWith("pawn-analysis:preprocess/")
      ),
      JSON.stringify(diagnostics)
    );
    evidence.checks.push(
      "Verified compiler constants, a generated callback, an escaped space and a textual command alias through the language server."
    );
    notify("textDocument/didSave", { textDocument: { uri }, text: source });
    notify("textDocument/didClose", { textDocument: { uri } });
    await request("shutdown", null);
    notify("exit", null);
    await Promise.race([
      protocolClosed,
      new Promise((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("LSP did not exit")),
          5000
        );
        timer.unref();
      }),
    ]);
    assert.deepEqual(errors, []);
    evidence.checks.push(
      "Real pawnlsp through Rust-owned stdio: initialization, completion, cross-file definition, formatting, incremental Unicode/CRLF edits, diagnostics, save/close, shutdown/exit"
    );
  } finally {
    child.stdin.end();
    await closed;
    for (const request of pending.values()) clearTimeout(request.timeout);
  }
}

try {
  assert.equal(
    spawnSync(tool("pawnlsp"), ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    }).stdout.trim(),
    versions.pawnlsp
  );
  await cp(path.join(root, "fixtures/minimal"), workspace, {
    recursive: true,
    filter: (file) => !file.includes(path.sep + "output"),
  });
  await mkdir(path.join(workspace, "output"), { recursive: true });
  const valid = compile(workspace, 0);
  assert.ok(valid.stdout.includes("Pawn compiler " + versions.pawncc));
  const artifact = await readFile(path.join(workspace, "main.amx"));
  assert.ok(artifact.length > 56);
  assert.equal(artifact.readUInt16LE(4), 0xf1e0);
  evidence.checks.push(
    "Direct pinned open.mp compiler emits a real 32-bit AMX with no CLI wrapper"
  );
  const lspWorkspace = path.join(workspace, "LSP 🦀 # ~ %");
  await cp(path.join(root, "fixtures/minimal"), lspWorkspace, {
    recursive: true,
    filter: (file) => !file.includes(`${path.sep}output`),
  });
  // The real server must expand tag-pattern macros before checking native arity.
  // Keep this in the LSP-only copy; the compiler fixture stays independent.
  const include = path.join(lspWorkspace, "math.inc");
  const unused = path.join(lspWorkspace, "dependencies", "unused");
  await mkdir(unused, { recursive: true });
  await writeFile(path.join(unused, "math.inc"), "#error Unconfigured SDK\n");
  await writeFile(
    include,
    (await readFile(include, "utf8")) +
      "\n#define STYLE_TAG(%0) t_%0\n" +
      "#define STYLE: STYLE_TAG(STYLE):\n" +
      "native bool:ApplyStyle(Text:textid, STYLE:style);\n" +
      "#define Link:%0->%1; stock %0() { return %1(); }\n"
  );
  const entry = path.join(lspWorkspace, "main.pwn");
  await writeFile(
    entry,
    (await readFile(entry, "utf8")).replace(
      "new result",
      "ApplyStyle(Text:0, STYLE:2);\n    new result"
    )
  );
  await verifyLsp(lspWorkspace);
  const externalProject = path.join(workspace, "external SDK project");
  const sdk = path.join(workspace, "shared SDK");
  await cp(lspWorkspace, externalProject, { recursive: true });
  await mkdir(sdk);
  await rename(
    path.join(externalProject, "math.inc"),
    path.join(sdk, "math.inc")
  );
  const manifestPath = path.join(externalProject, "pawn.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.build = {};
  manifest.builds = [
    { name: "sdk", includes: ["../shared SDK"], constants: { SDK_BUILD: 1 } },
  ];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await verifyLsp(externalProject, sdk, "sdk");
  evidence.checks.push(
    "The selected build resolves its external SDK, skips inactive includes and ignores unconfigured dependency folders."
  );

  await writeFile(
    path.join(workspace, "main.pwn"),
    "main() { MissingFunction(); }\n"
  );
  await rm(path.join(workspace, "main.amx"));
  const invalid = compile(workspace, 1);
  assert.match(invalid.stdout + invalid.stderr, /error 017:.*MissingFunction/);
  await assert.rejects(stat(path.join(workspace, "main.amx")), {
    code: "ENOENT",
  });
  evidence.failureOutput = invalid.stdout + invalid.stderr;
  evidence.checks.push(
    "Broken source fails with actual compiler error output; native/core tests verify diagnostic parsing and stale-artifact cleanup"
  );
  await mkdir(path.join(root, "test-results"), { recursive: true });
  await writeFile(
    path.join(root, "test-results/tool-integration.json"),
    JSON.stringify(evidence, null, 2)
  );
  console.log(evidence.checks.join("\n"));
} finally {
  await removeTemporary(workspace, tmpdir(), "ompide ");
}
