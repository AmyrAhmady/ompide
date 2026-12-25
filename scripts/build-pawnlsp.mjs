// Explicit developer/release preparation. The application never invokes this script.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  copyFile,
  cp,
  chmod,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { listFiles, removeTemporary } from "./release-support.mjs";
import { copyPackageNotices } from "./release-notices.mjs";
import {
  selectGo,
  goBuildEnvironment,
  goModuleDirectory,
  goExecutableArgument,
} from "./go-toolchain.mjs";
import { listToolArchive, extractToolArchive } from "./tool-archive.mjs";
import { hostTarget, toolManifest } from "./toolchain-target.mjs";
import { localBuildMatches, buildRecord } from "./lsp-build-record.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, ".tools-cache");
const pin = JSON.parse(
  await readFile(path.join(root, "toolchain/pawnlsp-build.json"), "utf8")
);
const tools = await toolManifest(root);
pin.compilerVersion = tools.tools.find(
  (item) => item.name === "pawncc"
)?.version;
if (!/^\d+\.\d+\.\d+$/.test(pin.compilerVersion))
  throw new Error("Missing or invalid bundled Pawn compiler version");
const host = hostTarget();
const tool = tools.tools.find((tool) => tool.name === "pawnlsp");
const destination = path.join(root, "src-tauri/binaries", tool.destination);
const licenseDirectory = path.join(root, "src-tauri/binaries/licenses");
const licenseIndex = path.join(licenseDirectory, "pawnlsp-dependencies.json");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const download = process.argv.includes("--download");
const reproducible = process.argv.includes("--reproducible");
if (!process.argv.includes("--rebuild")) {
  try {
    const notices = JSON.parse(await readFile(licenseIndex, "utf8"));
    const noticeFiles = new Set(
      await listFiles(path.join(licenseDirectory, "pawnlsp-dependencies"))
    );
    if (
      localBuildMatches(
        notices,
        pin,
        tool,
        sha256(await readFile(destination)),
        reproducible,
        `${host.goos}/amd64`
      ) &&
      Array.isArray(notices.dependencies) &&
      notices.dependencies.length > 0 &&
      notices.dependencies.every(
        (dependency) =>
          Array.isArray(dependency.notices) &&
          dependency.notices.length > 0 &&
          dependency.notices.every((file) => noticeFiles.has(file))
      )
    ) {
      console.log(`Verified cached pawnlsp ${pin.version}`);
      process.exit(0);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const environment = goBuildEnvironment(
  process.env,
  download,
  reproducible,
  host.goos
);
const { executable: go, version: goVersion } = await selectGo({
  executable: goExecutableArgument(process.argv.slice(2)),
  version: pin.minimumGoVersion,
  exactVersion: reproducible ? pin.goVersion : undefined,
  environment,
  goos: host.goos,
});
console.log(`Using ${goVersion}: ${go}`);

await mkdir(cache, { recursive: true });
const archive = path.join(cache, pin.source.archive);
let bytes;
try {
  bytes = await readFile(archive);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (!bytes) {
  if (!download)
    throw new Error(
      `Missing ${archive}. Supply the pinned archive manually or explicitly run tools:build-lsp with --download. Source: ${pin.source.url}`
    );
  console.log(`Downloading pinned PawnKit source: ${pin.source.url}`);
  const response = await fetch(pin.source.url);
  if (!response.ok)
    throw new Error(`Source download failed: ${response.status}`);
  bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== pin.source.sha256)
    throw new Error("Source archive checksum mismatch");
  await writeFile(archive, bytes);
}
if (sha256(bytes) !== pin.source.sha256)
  throw new Error("Source archive checksum mismatch");
const patch = path.join(root, "toolchain", pin.patch.path);
if (sha256(await readFile(patch)) !== pin.patch.sha256)
  throw new Error("Source patch checksum mismatch");
const staging = await mkdtemp(path.join(cache, "pawnlsp-build-"));
try {
  const prefix = `pawnlsp-${pin.source.commit}`;
  const entries = listToolArchive(archive).trim().split(/\r?\n/);
  if (
    entries.some(
      (entry) =>
        !entry.startsWith(`${prefix}/`) ||
        entry.replaceAll("\\", "/").split("/").includes("..")
    )
  )
    throw new Error("Unsafe source archive path");
  extractToolArchive(archive, staging);
  const source = path.join(staging, prefix);
  const moduleText = await readFile(path.join(source, "go.mod"), "utf8");
  if (
    `go${moduleText.match(/^go\s+(\d+\.\d+\.\d+)\s*$/m)?.[1]}` !==
    pin.minimumGoVersion
  )
    throw new Error("Pinned minimum Go version disagrees with upstream go.mod");
  const directory = path.relative(root, source).replaceAll("\\", "/");
  execFileSync("git", ["apply", "--check", `--directory=${directory}`, patch], {
    cwd: root,
    windowsHide: true,
  });
  execFileSync("git", ["apply", `--directory=${directory}`, patch], {
    cwd: root,
    windowsHide: true,
  });
  const runGo = (args) =>
    execFileSync(go, args, {
      cwd: source,
      env: environment,
      stdio: "inherit",
      windowsHide: true,
    });
  // Vendor only in this disposable source tree; never edit the user's Go cache.
  const modulePatch = path.join(root, "toolchain", pin.modulePatch.path);
  if (sha256(await readFile(modulePatch)) !== pin.modulePatch.sha256)
    throw new Error("PawnKit dependency patch checksum mismatch");
  runGo([
    "test",
    "-mod=mod",
    "github.com/pawnkit/pawn-analysis",
    "github.com/pawnkit/pawn-parser",
    "github.com/pawnkit/pawnlint/pkg/lint",
  ]);
  runGo(["mod", "vendor"]);
  execFileSync(
    "git",
    ["apply", "--check", `--directory=${directory}`, modulePatch],
    { cwd: root, windowsHide: true }
  );
  execFileSync("git", ["apply", `--directory=${directory}`, modulePatch], {
    cwd: root,
    windowsHide: true,
  });
  runGo([
    "test",
    "-mod=vendor",
    "github.com/pawnkit/pawn-analysis",
    "github.com/pawnkit/pawn-analysis/preprocess",
    "github.com/pawnkit/pawnlint/pkg/editor",
    "github.com/pawnkit/pawn-project/paths",
    "github.com/pawnkit/pawn-parser",
    "github.com/pawnkit/pawnfmt",
  ]);
  runGo(["test", "-mod=vendor", "./..."]);
  runGo(["mod", "verify"]);
  const executable = path.join(staging, `pawnlsp${host.suffix}`);
  runGo([
    "build",
    "-mod=vendor",
    "-trimpath",
    "-buildvcs=false",
    `-ldflags=-s -w -buildid= -X main.version=${pin.version} -X github.com/pawnkit/pawnlsp/lsp.compilerVersion=${pin.compilerVersion}`,
    "-o",
    executable,
    "./cmd/pawnlsp",
  ]);
  const builtHash = sha256(await readFile(executable));
  if (
    reproducible &&
    tool.executableSha256 &&
    builtHash !== tool.executableSha256
  ) {
    await copyFile(
      executable,
      path.join(cache, `pawnlsp-reproduction${host.suffix}`)
    );
    throw new Error(
      `Built server checksum ${builtHash} differs from the pinned artifact ${tool.executableSha256}`
    );
  }
  const buildInfo = JSON.parse(
    execFileSync(go, ["version", "-m", "-json", executable], {
      cwd: source,
      env: environment,
      encoding: "utf8",
      windowsHide: true,
    })
  );
  const noticeStaging = path.join(staging, "notices");
  await mkdir(noticeStaging);
  const dependencies = [
    await copyPackageNotices(source, noticeStaging, {
      ecosystem: "go",
      name: buildInfo.Main.Path,
      version: pin.version,
    }),
  ];
  // Vendored binaries omit sums from Go's executable build information. Keep
  // replacement provenance from the already verified, patched module lockfile.
  const moduleSums = new Map(
    (await readFile(path.join(source, "go.sum"), "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [name, version, checksum] = line.split(" ");
        return [`${name} ${version}`, checksum];
      })
  );
  for (const dependency of buildInfo.Deps) {
    const module = dependency.Replace || dependency;
    const directory = goModuleDirectory(
      go,
      `${module.Path}@${module.Version}`,
      { cwd: source, env: environment }
    );
    dependencies.push(
      await copyPackageNotices(directory, noticeStaging, {
        ecosystem: "go",
        name: dependency.Path,
        version: dependency.Version,
        ...(pin.modulePatch.modules.includes(dependency.Path)
          ? { patchSha256: pin.modulePatch.sha256 }
          : {}),
        ...(dependency.Replace
          ? {
              replacement: {
                name: module.Path,
                version: module.Version,
                checksum:
                  module.Sum ||
                  moduleSums.get(`${module.Path} ${module.Version}`),
              },
            }
          : {}),
      })
    );
  }
  await mkdir(licenseDirectory, { recursive: true });
  const noticeDestination = path.join(licenseDirectory, "pawnlsp-dependencies");
  try {
    await removeTemporary(
      noticeDestination,
      licenseDirectory,
      "pawnlsp-dependencies"
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await cp(noticeStaging, noticeDestination, { recursive: true });
  await writeFile(
    licenseIndex,
    JSON.stringify(
      {
        schemaVersion: 1,
        executableSha256: builtHash,
        build: buildRecord(pin, goVersion, `${host.goos}/amd64`),
        dependencies,
      },
      null,
      2
    ) + "\n"
  );
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(executable, destination);
  if (host.goos === "linux") await chmod(destination, 0o755);
  console.log(
    `Verified pawnlsp ${pin.version} built with ${goVersion}: ${builtHash}`
  );
} finally {
  await removeTemporary(staging, cache, "pawnlsp-build-");
}
