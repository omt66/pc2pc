import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { nativeCommand } from "./native.ts"
import type { ControlRole, SecureChannel } from "./secure-channel.ts"
import { opposite, sideEdge } from "./sides.ts"

export function controlMode(
  mode: string,
  options: { control?: string; "allow-control"?: boolean; "clipboard-only"?: boolean },
  platform = process.platform,
): { role?: ControlRole; edge?: string } {
  let edge = options.control
  let allow = options["allow-control"]
  if (options["clipboard-only"]) {
    if (edge !== undefined || allow) throw new Error("Remove control flags when using --clipboard-only.")
    return {}
  }
  if (platform === "win32" && mode === "listen" && !allow) {
    edge ??= "left"
    if (!opposite.has(edge)) throw new Error("Use --control left|right|top|bottom.")
    return { role: "send-mouse", edge }
  }
  if (platform === "darwin" && mode === "connect" && edge === undefined) return { role: "receive-mouse" }
  if (platform === "darwin" && mode === "listen") edge ??= "left"
  if (platform === "win32" && mode === "connect") allow = true
  if (edge !== undefined) {
    if (platform !== "darwin" || allow || !opposite.has(edge))
      throw new Error("Use --control left|right|top|bottom on a Mac or Windows server without --allow-control.")
    return { role: "send", edge }
  }
  if (allow) {
    if (platform !== "win32" && platform !== "linux") throw new Error("Use --allow-control on Windows or Linux.")
    return { role: "receive" }
  }
  return {}
}

export function compatibleControl(role: ControlRole, peer: unknown, windowsInput = false) {
  if (windowsInput)
    return (role === "send-mouse" && peer === "receive") || (role === "receive" && peer === "send-mouse")
  let peers: Record<ControlRole, ControlRole> = {
    send: "receive", receive: "send", "send-mouse": "receive-mouse", "receive-mouse": "send-mouse",
  }
  return peer === peers[role]
}

// Only forward a single numeric command to the input helper. Never forward peer
// strings as PowerShell source, command-line options or clipboard operations.
export function validInput(event: string) {
  return /^(move \d{1,5} \d{1,5}|button [012] [01]|key \d{1,3} [01]|scroll -?\d{1,6} -?\d{1,6}|release)$/.test(event)
}

// Command and Control share one remote Ctrl key. Release it only when both are up.
export function macShortcuts(send: (event: string) => void) {
  let command = false
  let control = false
  return (event: string) => {
    if (event === "release") command = control = false
    let wasDown = command || control
    if (event === "key 91 1" || event === "key 91 0") command = event.endsWith("1")
    else if (event === "key 17 1" || event === "key 17 0") control = event.endsWith("1")
    else return send(event)
    let down = command || control
    if (down !== wasDown) send(down ? "key 17 1" : "key 17 0")
  }
}

type Command = ReturnType<typeof nativeCommand>

function launch([program, ...args]: Command, line: (event: string) => void, fail: (error: Error) => void) {
  let child = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true })
  child.on("error", fail)
  child.stdin.on("error", fail)
  child.on("exit", () => fail(new Error("Input helper stopped.")))
  createInterface({ input: child.stdout }).on("line", line)
  return child
}

// A single native helper owns the cursor. Route by a fresh ID so buffered input
// from a disconnected screen can never reach a replacement with the same name.
export class InputRouter {
  private helper?: ReturnType<typeof launch>
  private nextId = 0
  private screens = new Map<number, { channel: SecureChannel; send: (event: string) => void }>()

  add(command: Command, channel: SecureChannel, edge: string, size: string, send: (event: string) => void) {
    if (!this.helper) {
      let child = launch(command, (line) => {
        let split = line.indexOf(" ")
        this.screens.get(Number(line.slice(0, split)))?.send(line.slice(split + 1))
      }, (error) => {
        if (this.helper !== child) return
        this.helper = undefined
        for (let { channel } of this.screens.values()) channel.fail(error)
        this.screens.clear()
      })
      this.helper = child
    }
    let child = this.helper
    let id = ++this.nextId
    this.screens.set(id, { channel, send })
    child.stdin.write(`add ${id} ${edge} ${channel.side ?? edge} ${size}\n`)
    channel.once("close", () => {
      if (!this.screens.delete(id)) return
      if (this.screens.size) child.stdin.write(`remove ${id}\n`)
      else {
        this.helper = undefined
        child.stdin.end()
      }
    })
  }
}

export function startControl(
  channel: SecureChannel,
  edge?: string,
  options: {
    command?: Command
    router?: InputRouter
    log?: (message: string) => void
    preparePaste?: () => Promise<boolean>
  } = {},
) {
  let { command = nativeCommand(process.platform, true), router = new InputRouter(), log = console.log } = options
  let fromPC = channel.windowsInput || channel.control === "send-mouse" || channel.control === "receive-mouse"
  if (!options.command && channel.control === "send-mouse") command.push("-SendMouse")
  if (!options.command && channel.control === "receive-mouse") command.push("--receive-mouse")
  let registered = false
  let helper: ReturnType<typeof spawn> | undefined
  let closed = false
  let onReceiver = false
  let pasteEnabled = false
  let shortcutsEnabled = false
  let keyboardEnabled = channel.windowsInput
  let ctrlDown = false
  let keyboardUsed = false
  let focus = 0
  let receiverIsClient = edge ? !channel.isClient : channel.isClient
  // The configured edge is relative to the sender, which can itself be the client.
  let clientSide = edge ? channel.side ?? (channel.isClient ? opposite.get(edge) : edge) : undefined
  function logReady(side: string, keyboard: boolean) {
    let senderEdge = receiverIsClient ? sideEdge(side) : opposite.get(sideEdge(side)!)
    let sender = fromPC ? "PC" : "Mac"
    log(`Control enabled. Client (${side}). Move past the ${sender}'s ${senderEdge} edge. Press Esc on the ${sender} to return.`)
    if (fromPC && !keyboard)
      log("Keyboard forwarding unconfirmed. Check pc2pc -v on both computers and restart both processes.")
  }
  function logKeyboard() {
    if (keyboardUsed) return
    keyboardUsed = true
    log(edge ? "Forwarding keyboard input to the client." : "Received keyboard input from the PC.")
  }
  function logCrossing(event: string, side?: unknown) {
    if (!onReceiver && event.startsWith("move ")) onReceiver = true
    else if (onReceiver && event === "release") onReceiver = false
    else return
    let destination = onReceiver === receiverIsClient ? "client" : "server"
    let location = destination === "client" && typeof side === "string" && sideEdge(side) ? side : undefined
    log(`[${new Date().toLocaleString()}] In ${destination}${location ? ` (${location})` : ""}`)
    return location
  }
  let lastPing = Date.now()
  function send(event: string) {
    let side = edge ? logCrossing(event, clientSide) : undefined
    channel.send({ type: "control", event, clientSide: side })
  }
  let forward = fromPC ? send : macShortcuts(send)
  let heartbeat = setInterval(() => {
    if (channel.socket.destroyed) return
    if (Date.now() - lastPing > 10000) return channel.fail(new Error("Remote control timed out."), true)
    channel.send({ type: "control", event: "ping" })
  }, 2000)
  channel.once("close", () => {
    closed = true
    clearInterval(heartbeat)
    // EOF releases held buttons and keys on the receiver.
    helper?.stdin?.end()
  })
  async function paste() {
    // Don't paste into a different window after a slow clipboard transfer.
    let target = focus
    let start = Date.now()
    let ready = options.preparePaste ? await options.preparePaste() : true
    if (closed || channel.socket.destroyed || target !== focus) return
    if (!ready || Date.now() - start >= 2000) return log("Paste skipped. Try again when the client clipboard is ready.")
    if (!channel.windowsInput) return send("paste")
    // Windows and Linux accept virtual keys. Ctrl may have been released during the copy.
    if (!ctrlDown) send("key 17 1")
    send("key 86 1")
    send("key 86 0")
    if (!ctrlDown) send("key 17 0")
  }
  function onInput(event: string) {
    if (closed || channel.socket.destroyed) return
    if (channel.control === "receive-mouse" && event.startsWith("screen ") && / paste( shortcuts( keyboard)?)?$/.test(event)) {
      // Older servers require the original screen event format.
      pasteEnabled = true
      shortcutsEnabled = event.includes(" shortcuts")
      keyboardEnabled = event.endsWith(" keyboard")
      channel.send({ type: "control", event: event.split(" paste")[0], paste: true, shortcuts: shortcutsEnabled, keyboard: keyboardEnabled })
      return
    }
    if (event === "keyboard-unavailable") return log("Windows could not capture the keyboard. Control stayed on the PC.")
    if (fromPC && event.startsWith("key ")) {
      if (!(edge && keyboardEnabled && onReceiver)) return
      if (event.startsWith("key 17 ")) ctrlDown = event.endsWith(" 1")
      logKeyboard()
    }
    if (event === "paste-unavailable") return log("Windows could not reserve Ctrl+V. Use Command+V on the Mac.")
    if (event.startsWith("shortcut ")) {
      if (edge && shortcutsEnabled && onReceiver) send(event)
      return
    }
    if (event === "release") ctrlDown = false
    if (event === "release" || event.startsWith("button ")) focus++
    if (event === "paste") {
      if (edge && (channel.windowsInput || pasteEnabled) && onReceiver) void paste().catch(error => log(`Paste failed: ${error.message}`))
      return
    }
    if ((event === "ready" || event === "ready keyboard") && edge && clientSide) {
      let keyboard = keyboardEnabled && event === "ready keyboard"
      logReady(clientSide, keyboard)
      channel.send({ type: "control", event: "ping", clientSide, keyboard })
      return
    }
    forward(event)
  }
  channel.on("control", (event: unknown, side: unknown, supportsPaste: boolean, supportsShortcuts: boolean, supportsKeyboard: boolean) => {
    if (event === "ping") {
      lastPing = Date.now()
      if (!edge && !clientSide && typeof side === "string" && sideEdge(side)) {
        clientSide = side
        logReady(side, supportsKeyboard)
      }
      return
    }
    if (typeof event === "string" && event.length <= 32) {
      if (edge && !registered && /^screen [1-9]\d{0,4} [1-9]\d{0,4}$/.test(event)) {
        registered = true
        // Request the full Windows keyboard hook. Only virtual keys go to these clients.
        if (channel.windowsInput) return router.add(command, channel, edge, event.slice(7) + " paste shortcuts keyboard", onInput)
        pasteEnabled = channel.control === "send-mouse" && supportsPaste
        shortcutsEnabled = pasteEnabled && supportsShortcuts
        keyboardEnabled = shortcutsEnabled && supportsKeyboard
        let features = shortcutsEnabled ? " paste shortcuts" : pasteEnabled ? " paste" : ""
        if (keyboardEnabled) features += " keyboard"
        return router.add(command, channel, edge, event.slice(7) + features, onInput)
      }
      let valid = validInput(event)
      if (fromPC && event.startsWith("key ")) valid &&= keyboardEnabled && onReceiver
      if (event === "paste") valid = pasteEnabled && onReceiver
      if (/^shortcut \d{1,3} [01]$/.test(event)) valid = shortcutsEnabled && onReceiver
      if (!edge && helper && valid) {
        if (helper.stdin!.writableLength > 65536) throw new Error("Remote input helper is unresponsive.")
        helper.stdin!.write(event + "\n")
        if (fromPC && event.startsWith("key ")) logKeyboard()
        logCrossing(event, clientSide ?? side)
        return
      }
    }
    throw new Error("Invalid remote input event.")
  })
  if (!edge) {
    helper = launch(command, onInput, (error) => {
      if (!closed) channel.fail(error)
    })
    if (fromPC) log("Allowing remote input from the paired PC. Press Ctrl+C here to stop.")
    else log("Allowing the paired Mac to control this desktop. Press Ctrl+C here to stop.")
  }
}
