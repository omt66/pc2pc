#!/usr/bin/env node
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import pkg from "../package.json" with { type: "json" }
import { ServerSides, opposite, peerLabel, sideEdge } from "./sides.ts"
import { SecureChannel } from "./secure-channel.ts"
import { pairingCredentials } from "./credentials.ts"
import { NativeClipboard } from "./native.ts"
import { LinuxClipboard } from "./linux.ts"
import { runLinuxControl } from "./linux-control.ts"
import { ClipboardHub } from "./session.ts"
import { DEFAULT_LIMIT } from "./transfer.ts"
import { compatibleControl, controlMode, startControl, InputRouter } from "./control.ts"

let help = `${pkg.name} — share clipboards, mouse and keyboard

  pc2pc [listen] [--bind <local-IP>]
  pc2pc connect <host> [--side <name>]

Enter the same passphrase (5–12 characters) on all computers once.
New copies sync to all connected clients. Each connection needs a unique side name.
The pairing key is saved after a successful connection.
Windows servers share mouse and keyboard with Windows, Mac and opted-in Linux clients.
Mac servers share mouse and keyboard with Windows and opted-in Linux clients.

  --side <name>       Client position: left (default), right, top, bottom, left2, etc.
  --control <edge>    Server screen edge (default for clients without --side)
  --allow-control     Accept remote input on Linux or Windows (default on Windows clients)
  --clipboard-only    Disable mouse and keyboard sharing
  --reset             Prompt again and replace the saved key after pairing
  PC2PC_PASSPHRASE    Environment override for unattended use

  --port <number>     TCP port (default 29810)
  --bind <IP>         Listen on a specific interface (default 0.0.0.0)
  --cache <folder>    Received files (default ~/.pc2pc/received)
  --limit-mib <MiB>   Maximum selection size (default 512)
  -v, --version       Show version and host OS
  -h, --help          Show help

Use a LAN address or the IP of a USB network interface. Press Ctrl+C to stop.`

function hostOS() {
  if (process.platform === "darwin") {
    let version = spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" })
    if (version.status === 0) return `macOS ${version.stdout.trim()}`
  }
  if (process.platform === "win32") return `${os.version()} ${os.release()}`
  if (process.platform === "linux") {
    try {
      let name = readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME=(.+)$/m)?.[1]
      if (name) return name.replace(/^["']|["']$/g, "")
    } catch {
      // Minimal Linux installations may only have kernel information.
    }
  }
  return `${os.type()} ${os.release()}`
}

async function main() {
  if (process.platform === "linux" && process.argv[2] === "--linux-control-helper") return runLinuxControl()
  let { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
      reset: { type: "boolean" },
      control: { type: "string" },
      side: { type: "string" },
      "allow-control": { type: "boolean" },
      "clipboard-only": { type: "boolean" },
      port: { type: "string", default: "29810" },
      bind: { type: "string" },
      "limit-mib": { type: "string", default: String(DEFAULT_LIMIT / 1024 / 1024) },
      cache: { type: "string" },
    },
  })
  if (values.version)
    return console.log(`${pkg.name} v${pkg.version}\nHost OS: ${hostOS()} (${os.machine()})`)
  if (values.help) return console.log(help)
  let [mode = "listen", host] = positionals
  if (
    !["listen", "connect"].includes(mode) ||
    (mode === "listen" ? positionals.length > 1 : positionals.length !== 2) ||
    (mode === "connect" && (!host || values.bind !== undefined))
  )
    throw new Error(help)
  let port = Number(values.port),
    limit = Number(values["limit-mib"]) * 1024 * 1024
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Invalid port or size limit.")
  }
  let { role: control, edge } = controlMode(mode, values)
  if (values.side !== undefined && (mode !== "connect" || !sideEdge(values.side)))
    throw new Error(
      "Use --side on clients only. Start with left, right, top or bottom and optionally add letters, digits, - or _ (32 characters max).",
    )
  let side = mode === "listen" ? edge : values.side ?? (edge && opposite.get(edge))
  if (mode === "connect" && edge && sideEdge(side) !== opposite.get(edge))
    throw new Error("The client --side must be opposite the Mac client’s --control edge.")
  let passphrase = process.env.PC2PC_PASSPHRASE
  delete process.env.PC2PC_PASSPHRASE
  let { key, onPaired } = await pairingCredentials({ reset: values.reset, passphrase })
  let cache = path.resolve(values.cache ?? path.join(os.homedir(), ".pc2pc", "received"))
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  let clipboard = process.platform === "linux" ? new LinuxClipboard() : new NativeClipboard()
  let hub = new ClipboardHub(clipboard, { cache, limit })
  let active = new Set<SecureChannel>()
  let sides = new ServerSides()
  let router = new InputRouter()
  let server: net.Server | undefined
  let retry: NodeJS.Timeout | undefined
  let attempts = 0
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    clearTimeout(retry)
    server?.close()
    for (let channel of active) channel.close()
    clipboard.close()
  }
  function connect() {
    console.log(attempts ? `Reconnecting to ${host}:${port} (attempt ${attempts})…` : `Connecting to ${host}:${port}…`)
    attach(net.connect(port, host))
  }
  function attach(socket: net.Socket) {
    if (stopping) return socket.destroy()
    let channel = new SecureChannel(socket, key, mode === "connect", control, { side, sides })
    let canRetry = true
    active.add(channel)
    let peer = mode === "listen" ? `[${socket.remoteAddress}:${socket.remotePort}] ` : ""
    let log = (message: string) => console.log(peer + message)
    channel.once("ready", (peerControl) => {
      let peerName = channel.isClient ? "server" : channel.side
      if (peerName) peer = peerLabel(peerName, channel.peerPlatform, socket.remoteAddress) + " "
      if (mode === "listen") log("Connected.")
      if (attempts) {
        console.log(`Reconnected to ${host}:${port}.`)
        attempts = 0
      }
      if (channel.control && compatibleControl(channel.control, peerControl, channel.windowsInput))
        startControl(channel, mode === "listen" && edge ? sideEdge(channel.side) : edge, {
          router, log, preparePaste: () => session.preparePaste(),
        })
      else if (values["clipboard-only"])
        log("Clipboard only. This computer started with --clipboard-only.")
      else if (!control && mode === "connect" && process.platform === "linux" && peerControl)
        log("Clipboard only. Reconnect on Linux with --allow-control to enable mouse and keyboard sharing.")
      else if (control && compatibleControl(control, peerControl, true))
        log("Clipboard only. Update pc2pc on both computers and reconnect to enable input from the Windows server.")
      else if (control === "receive-mouse" && !peerControl)
        log("Clipboard only. The server offered no mouse control. On the PC, check for Windows and pc2pc v0.1.8 or newer with npm start -- --version, then restart with npm start.")
      else if (control === "send-mouse" && !peerControl)
        log("Clipboard only. Reconnect the client without --clipboard-only. On Linux, add --allow-control.")
      else if (control === "send" && peerControl === "send-mouse")
        log("Clipboard only. Both computers are sending input. On the Mac, use --side instead of --control to receive the PC mouse.")
      else if (control || peerControl)
        log("Clipboard only. Mouse and keyboard sharing is disabled, unsupported or in use.")
      onPaired?.()
      onPaired = undefined
    })
    channel.on("fault", (error, retryable) => {
      if (!retryable) canRetry = false
      console.error(`${peer}Connection failed: ${error.message}`)
      if (/unable to authenticate/i.test(error.message) && passphrase === undefined)
        console.error("Check that the passphrases match. Restart with --reset to enter a new one.")
    })
    channel.on("close", (reason) => {
      active.delete(channel)
      if (stopping) return
      console.log(`${peer}Disconnected: ${reason}`)
      if (mode === "connect") {
        if (canRetry) {
          attempts++
          console.log("Reconnecting in 5 seconds. Press Ctrl+C to stop.")
          retry = setTimeout(connect, 5000)
          return
        }
        process.exitCode = 1
        stop()
      }
    })
    let session = hub.attach(channel, log)
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    await clipboard.read()
    if (stopping) return
    if (mode === "connect") return connect()
    let bind = values.bind ?? "0.0.0.0"
    server = net.createServer(attach)
    server.on("error", (error) => {
      console.error(error.message)
      process.exitCode = 1
      stop()
    })
    server.listen(port, bind, () => {
      console.log(`Listening on ${bind}:${port}`)
      if (bind !== "0.0.0.0") return
      for (let [name, addresses] of Object.entries(os.networkInterfaces())) {
        for (let address of addresses ?? []) {
          if (address.family === "IPv4" && !address.internal) console.log(`  ${name}: ${address.address}`)
        }
      }
    })
  } catch (error) {
    stop()
    throw error
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
