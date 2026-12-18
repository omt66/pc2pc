import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { dirname } from "node:path"
import pkg from "../package.json" with { type: "json" }

// npm also calls the publish hook after a direct `npm publish`.
if (!["run", "run-script"].includes(process.env.npm_command)) process.exit(0)

if (process.platform !== "darwin") throw new Error("Pack and publish on macOS to build the universal helpers.")
execFileSync("sh", ["scripts/build-mac.sh", "--universal"], { stdio: "inherit" })

// Node cannot strip types from dependencies installed under node_modules.
let dir = "build/npm"
mkdirSync(`${dir}/src`, { recursive: true })
let files = [
  "README.md",
  "LICENSE",
  "native/windows/Clipboard.ps1",
  "native/windows/Control.ps1",
]
for (let file of files) {
  mkdirSync(`${dir}/${dirname(file)}`, { recursive: true })
  copyFileSync(file, `${dir}/${file}`)
}
files.push("build/pc2pc-control", "build/pc2pc-bridge-clipboard")
for (let file of readdirSync("src")) {
  if (!file.endsWith(".ts")) continue
  let js = stripTypeScriptTypes(readFileSync(`src/${file}`, "utf8")).replace(
    /(from "\.\/[^"]+)\.ts"/g,
    '$1.js"',
  )
  let output = `src/${file.replace(/\.ts$/, ".js")}`
  writeFileSync(`${dir}/${output}`, js, { mode: file === "cli.ts" ? 0o755 : 0o644 })
  files.push(output)
}

let { devDependencies, scripts, ...manifest } = pkg
manifest.bin = { pc2pc: "src/cli.js" }
manifest.files = files
writeFileSync(`${dir}/package.json`, JSON.stringify(manifest, null, 2) + "\n")
let action = process.argv[2] === "--pack" ? ["pack", "--pack-destination", ".."] : ["publish", ...process.argv.slice(2)]
let result = spawnSync(process.execPath, [process.env.npm_execpath, ...action], {
  cwd: dir,
  stdio: "inherit",
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
