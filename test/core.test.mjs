import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import { once } from "node:events"
import { randomBytes } from "node:crypto"
import { SecureChannel, parseKey } from "../src/secure-channel.ts"
import { Receiver, prepareFiles, prepareContent, sendBundle, safeRelative } from "../src/transfer.ts"
import { ClipboardHub } from "../src/session.ts"
import { ServerSides, peerLabel, sideEdge } from "../src/sides.ts"
import { InputRouter, compatibleControl, controlMode, macShortcuts, startControl, validInput } from "../src/control.ts"

function temporary(t) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), "pc2pc-bridge-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
async function pair(t, otherKey, clientControl, serverControl, sides, side) {
  let key = randomBytes(32)
  let server = net.createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  let accepted = once(server, "connection")
  let socket = net.connect(server.address().port, "127.0.0.1")
  let [remote] = await accepted
  let a = new SecureChannel(socket, key, true, clientControl, { side })
  let b = new SecureChannel(remote, otherKey ?? key, false, serverControl, { sides })
  t.after(() => {
    a.close()
    b.close()
    server.close()
  })
  return { a, b }
}
async function until(condition) {
  let deadline = Date.now() + 4000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for clipboard synchronization")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
class FakeClipboard {
  constructor() {
    this.revision = 1
    this.content = { kind: "text", text: "private initial clipboard" }
    this.writes = 0
  }
  async read() {
    return { ...this.content, revision: String(this.revision) }
  }
  async write(content) {
    this.content = content
    this.revision++
    this.writes++
    return { revision: String(this.revision) }
  }
  copy(content) {
    this.content = content
    this.revision++
  }
}

test("authenticated encrypted messages travel in both directions", async (t) => {
  let { a, b } = await pair(t)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let received = once(b, "message")
  a.send({ type: "sample", text: "Hello 🌍" })
  assert.deepEqual((await received)[0], { type: "sample", text: "Hello 🌍" })
  let reverse = once(a, "message")
  b.send({ type: "reply" })
  assert.equal((await reverse)[0].type, "reply")
})
test("control roles default to the server sending on supported platforms", () => {
  assert.deepEqual(controlMode("listen", {}, "darwin"), { role: "send", edge: "left" })
  assert.deepEqual(controlMode("connect", {}, "win32"), { role: "receive" })
  assert.deepEqual(controlMode("listen", { control: "right" }, "darwin"), { role: "send", edge: "right" })
  assert.deepEqual(controlMode("connect", { "allow-control": true }, "win32"), { role: "receive" })
  assert.deepEqual(controlMode("listen", {}, "win32"), { role: "send-mouse", edge: "left" })
  assert.deepEqual(controlMode("connect", {}, "darwin"), { role: "receive-mouse" })
  assert.deepEqual(controlMode("connect", {}, "linux"), {})
  assert.deepEqual(controlMode("connect", { "allow-control": true }, "linux"), { role: "receive" })
  assert.deepEqual(controlMode("listen", { "clipboard-only": true }, "darwin"), {})
  assert.deepEqual(controlMode("connect", { "clipboard-only": true }, "win32"), {})
  assert.deepEqual(controlMode("listen", { control: "right" }, "win32"), { role: "send-mouse", edge: "right" })
  assert.throws(() => controlMode("listen", { control: "up" }, "darwin"))
  assert.deepEqual(controlMode("connect", { "allow-control": true }, "darwin"), { role: "receive-mouse" })
  assert.throws(() => controlMode("listen", { control: "left", "clipboard-only": true }, "darwin"))
})
test("Windows and Mac negotiate mouse control and respect clipboard-only mode", () => {
  assert.equal(compatibleControl("send-mouse", "receive-mouse"), true)
  assert.equal(compatibleControl("receive-mouse", "send-mouse"), true)
  assert.equal(compatibleControl("receive-mouse", "send"), false)
  assert.equal(compatibleControl("send-mouse", "receive"), false)
  assert.deepEqual(controlMode("listen", { "clipboard-only": true }, "win32"), {})
  assert.deepEqual(controlMode("connect", { "clipboard-only": true }, "darwin"), {})
  assert.deepEqual(controlMode("listen", { "allow-control": true }, "win32"), { role: "receive" })
  assert.deepEqual(controlMode("connect", { control: "top" }, "darwin"), { role: "send", edge: "top" })
  assert.throws(() => controlMode("listen", { control: "up" }, "win32"))
})

for (let platform of ["win32", "linux"]) {
  test(`Windows controls a ${platform} client with native modifiers and Ctrl+V`, async t => {
    let server = controlMode("listen", {}, "win32")
    let client = controlMode("connect", platform === "linux" ? { "allow-control": true } : {}, platform)
    let { a, b } = await pair(t, undefined, client.role, server.role, new ServerSides(), "right2")
    let [clientReady, serverReady] = await Promise.all([once(a, "ready"), once(b, "ready")])
    assert.ok(a.windowsInput && b.windowsInput)
    assert.ok(compatibleControl(a.control, clientReady[0], a.windowsInput))
    assert.ok(compatibleControl(b.control, serverReady[0], b.windowsInput))
    let file = path.join(temporary(t), "events")
    let lines = []
    let log = line => lines.push(line)
    let input
    let router = { add(command, channel, edge, size, send) {
      assert.equal(command.at(-1), "-SendMouse")
      assert.equal(edge, "right")
      assert.equal(size, "800 600 paste shortcuts keyboard")
      input = send
    } }
    startControl(b, sideEdge(b.side), { router, log, preparePaste: async () => true })
    startControl(a, undefined, { log, command: [process.execPath, "-e", `
      process.stdin.on("data", chunk => require("node:fs").appendFileSync(process.argv[1], chunk))
      console.log("screen 800 600")
    `, file] })
    await until(() => input)
    input("ready keyboard")
    input("key 65 1")
    let events = ["move 3 10", "button 0 1", "button 0 0", "scroll 0 -120", "key 91 1", "key 91 0", "key 17 1"]
    events.forEach(input)
    input("paste")
    if (platform === "linux") input("key 17 0") // Ctrl released before the clipboard is ready.
    await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("key 86 0"))
    if (platform === "win32") input("key 17 0")
    input("release")
    input("key 65 1")
    await until(() => fs.readFileSync(file, "utf8").endsWith("release\n"))
    if (platform === "linux") events.push("key 17 0", "key 17 1")
    events.push("key 86 1", "key 86 0", "key 17 0", "release")
    assert.equal(fs.readFileSync(file, "utf8"), events.join("\n") + "\n")
    assert.equal(lines.filter(line => line.includes("PC's right edge")).length, 2)
    assert.ok(lines.every(line => !line.includes("Mac")))
  })
}

test("Windows input requires both peers to opt in and support it", async t => {
  for (let [client, server] of [[undefined, "send-mouse"], ["receive", undefined], ["receive", "send"], ["receive-mouse", "send-mouse"]]) {
    let { a, b } = await pair(t, undefined, client, server, new ServerSides())
    await Promise.all([once(a, "ready"), once(b, "ready")])
    assert.ok(!a.windowsInput && !b.windowsInput)
  }
  // Legacy versions exchange the same roles without the capability flag.
  let { a, b } = await pair(t, undefined, "receive", "send-mouse", new ServerSides())
  for (let channel of [a, b]) {
    let send = channel.send.bind(channel)
    channel.send = ({ windowsInput, ...message }) => send(message)
  }
  let [client, server] = await Promise.all([once(a, "ready"), once(b, "ready")])
  assert.equal(compatibleControl(a.control, client[0], a.windowsInput), false)
  assert.equal(compatibleControl(b.control, server[0], b.windowsInput), false)
})

for (let [side, y] of [["top", 1077], ["bottom", 3]]) {
  test(`Windows sends mouse events to the Mac on the ${side} edge`, async t => {
    let folder = temporary(t)
    let file = path.join(folder, "mouse")
    let { a, b } = await pair(t, undefined, "receive-mouse", "send-mouse", new ServerSides(), side)
    let [client, server] = await Promise.all([once(a, "ready"), once(b, "ready")])
    assert.ok(compatibleControl(a.control, client[0]) && compatibleControl(b.control, server[0]))
    let lines = []
    let log = line => lines.push(line)
    startControl(b, sideEdge(b.side), { log, command: [process.execPath, "-e", `
      process.stdin.once("data", chunk => {
        require("node:assert/strict").equal(String(chunk), "add 1 ${side} ${side} 1921 1081\\n")
        console.log("1 ready\\n1 move 960 ${y}\\n1 button 0 1\\n1 release")
      })
    `] })
    startControl(a, undefined, { log, command: [process.execPath, "-e", `
      process.stdin.on("data", chunk => require("node:fs").appendFileSync(process.argv[1], chunk))
      console.log("screen 1921 1081")
    `, file] })
    await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("release\n"))
    assert.equal(fs.readFileSync(file, "utf8"), `move 960 ${y}\nbutton 0 1\nrelease\n`)
    assert.equal(lines.filter(line => line.includes(`PC's ${side} edge`)).length, 2)
    assert.equal(lines.filter(line => line.includes("Keyboard forwarding unconfirmed")).length, 2)
    let fault = once(a, "fault")
    b.send({ type: "control", event: "key 65 1" })
    assert.match((await fault)[0].message, /Invalid remote input/)
  })
}

test("PC Ctrl shortcuts only reach the active Mac and Ctrl+V waits for a fresh copy", async t => {
  let folder = temporary(t)
  let file = path.join(folder, "input")
  let { a, b } = await pair(t, undefined, "receive-mouse", "send-mouse", new ServerSides(), "left")
  let pc = new FakeClipboard(), mac = new FakeClipboard()
  let options = { cache: folder, log() {} }
  new ClipboardHub(mac, options).attach(a)
  let session = new ClipboardHub(pc, options).attach(b)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let input, registration
  let router = { add(command, channel, edge, size, send) { registration = size; input = send } }
  startControl(b, "left", { router, log() {}, preparePaste: () => session.preparePaste() })
  startControl(a, undefined, { log() {}, command: [process.execPath, "-e", `
    process.stdin.on("data", chunk => require("node:fs").appendFileSync(process.argv[1], chunk))
    console.log("screen 800 600 paste shortcuts")
  `, file] })
  await until(() => input)
  assert.equal(registration, "800 600 paste shortcuts")
  let pasted = []
  a.on("control", event => { if (event === "paste") pasted.push(mac.content.text) })
  input("shortcut 90 0")
  input("move 1 1")
  input("key 65 1") // Legacy helpers only accept shortcuts.
  input("shortcut 90 0")
  input("shortcut 90 1")
  pc.copy({ kind: "text", text: "just copied" })
  input("paste")
  await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("paste\n"))
  input("paste")
  input("button 0 1")
  input("paste")
  input("release")
  input("paste")
  input("shortcut 90 0")
  await until(() => fs.readFileSync(file, "utf8").endsWith("release\n"))
  assert.deepEqual(pasted, ["just copied"])
  assert.equal(fs.readFileSync(file, "utf8"), "move 1 1\nshortcut 90 0\nshortcut 90 1\npaste\nbutton 0 1\nrelease\n")
  let fault = once(a, "fault")
  b.send({ type: "control", event: "paste" })
  assert.match((await fault)[0].message, /Invalid remote input/)
})

test("PC keys and trackpad drags reach only the active keyboard-capable Mac", async t => {
  let file = path.join(temporary(t), "events")
  let { a, b } = await pair(t, undefined, "receive-mouse", "send-mouse", new ServerSides(), "left")
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let input
  let lines = []
  let log = line => lines.push(line)
  let router = { add(command, channel, edge, size, send) {
    assert.equal(size, "800 600 paste shortcuts keyboard")
    input = send
  } }
  startControl(b, "left", { router, log })
  startControl(a, undefined, { log, command: [process.execPath, "-e", `
    process.stdin.on("data", chunk => require("node:fs").appendFileSync(process.argv[1], chunk))
    console.log("screen 800 600 paste shortcuts keyboard")
  `, file] })
  await until(() => input)
  let events = ["move 700 200", "key 16 1", "key 65 1", "key 65 0", "key 16 0",
    "button 0 1", "move 500 300", "button 0 0", "release"]
  input("ready keyboard")
  input("key 66 1")
  events.forEach(input)
  input("key 67 1")
  await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("release\n"))
  assert.equal(fs.readFileSync(file, "utf8"), events.join("\n") + "\n")
  assert.equal(lines.filter(line => line.includes("Keyboard forwarding unconfirmed")).length, 0)
  assert.equal(lines.filter(line => line.includes("Forwarding keyboard input")).length, 1)
  assert.equal(lines.filter(line => line.includes("Received keyboard input")).length, 1)
  let fault = once(a, "fault")
  b.send({ type: "control", event: "key 65 1" })
  assert.match((await fault)[0].message, /Invalid remote input/)
})

test("paste-only Mac clients keep their original Windows hotkey registration", async t => {
  let { a, b } = await pair(t, undefined, "receive-mouse", "send-mouse", new ServerSides(), "left")
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let registration
  let router = { add(command, channel, edge, size) { registration = size } }
  startControl(b, "left", { router, log() {} })
  a.send({ type: "control", event: "screen 800 600", paste: true })
  await until(() => registration)
  assert.equal(registration, "800 600 paste")
})

test("Mac Command and Control share remote Ctrl across shortcuts and releases", () => {
  let translate = (...events) => {
    let sent = []
    events.forEach(macShortcuts((event) => sent.push(event)))
    return sent
  }
  let cmd = "key 91 1", cmdUp = "key 91 0", ctrl = "key 17 1", ctrlUp = "key 17 0"
  for (let letter of "ZCVAX") {
    let key = "key " + letter.charCodeAt(0)
    let tap = [key + " 1", key + " 0"]
    assert.deepEqual(translate(cmd, ...tap, cmdUp), [ctrl, ...tap, ctrlUp])
  }
  let copy = ["key 67 1", "key 67 0"]
  assert.deepEqual(translate(ctrl, cmd, ctrlUp, ...copy, cmdUp), [ctrl, ...copy, ctrlUp])
  assert.deepEqual(translate(cmd, ctrl, cmdUp, ...copy, ctrlUp), [ctrl, ...copy, ctrlUp])
  assert.deepEqual(translate(cmd, "release", cmd, cmdUp), [ctrl, "release", ctrl, ctrlUp])
})
test("control rejects malformed commands", () => {
  for (let event of ["button 3 1", "move 1 2\nkey 17 1", "key 1 2", "scroll 1 -", "screen 1 2"])
    assert.equal(validInput(event), false)
})
test("clipboard-only peers reject input", async (t) => {
  let { a, b } = await pair(t)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let fault = once(b, "fault")
  a.send({ type: "control", event: "move 1 1" })
  assert.match((await fault)[0].message, /disabled/)
})
test("authenticated control coexists with clipboard frames and closes both helpers", async (t) => {
  let folder = temporary(t)
  let mac = controlMode("listen", {}, "darwin")
  let win = controlMode("connect", {}, "win32")
  let { a, b } = await pair(t, undefined, win.role, mac.role)
  let [client, server] = await Promise.all([once(a, "ready"), once(b, "ready")])
  assert.deepEqual([client, server], [["send"], ["receive"]])
  let fake = (name, script) => [process.execPath, "-e", `
    let fs = require("node:fs")
    let file = process.argv[1]
    process.stdin.on("end", () => fs.appendFileSync(file, "closed"))
    process.stdin.resume()
    ${script}
  `, path.join(folder, name)]
  let log = t.mock.method(console, "log", () => {})
  startControl(b, mac.edge, { command: fake("mac", `
    process.stdin.once("data", chunk => {
      fs.writeFileSync(file, chunk)
      console.log("1 ready")
      console.log("1 move 17 33\\n1 move 18 33\\n1 button 0 1\\n1 key 65 1\\n1 scroll 0 -120\\n1 release")
    })
  `) })
  startControl(a, undefined, { command: fake("win", `
    process.stdin.on("data", chunk => fs.appendFileSync(file, chunk))
    console.log("screen 1920 1080")
  `) })
  let read = name => {
    let file = path.join(folder, name)
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  }
  await until(() => read("win").endsWith("release\n"))
  let received = once(a, "message")
  b.send({ type: "received", accepted: true, id: "1" })
  assert.equal((await received)[0].type, "received")
  b.close()
  await until(() => read("mac").endsWith("closed") && read("win").endsWith("closed"))
  assert.equal(read("mac"), "add 1 left left 1920 1080\nclosed")
  assert.equal(read("win"), "move 17 33\nmove 18 33\nbutton 0 1\nkey 65 1\nscroll 0 -120\nrelease\nclosed")
  let lines = log.mock.calls.map(call => call.arguments[0])
  let ready = lines.filter(line => line.startsWith("Control enabled."))
  assert.equal(ready.length, 2)
  assert.equal(ready[0], ready[1])
  assert.match(ready[0], /Client \(left\).*Mac's left edge.*Esc/)
  let crossings = lines.filter(line => line.includes(" In "))
  assert.deepEqual(crossings.map(line => line.replace(/^\[.+\] /, "")),
    ["In client (left)", "In server", "In client (left)", "In server"])
})
test("incorrect pairing key cannot authenticate", async (t) => {
  let { a, b } = await pair(t, randomBytes(32))
  let ready = false
  a.on("ready", () => {
    ready = true
  })
  b.on("ready", () => {
    ready = true
  })
  await Promise.race([once(a, "fault"), once(b, "fault")])
  assert.equal(ready, false)
})
test("tampered ciphertext is rejected", async (t) => {
  let { a, b } = await pair(t)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let failure = once(b, "fault")
  let frame = Buffer.alloc(36)
  frame.writeUInt32BE(32)
  a.socket.write(frame)
  await failure
  assert.equal(b.socket.destroyed, true)
})
test("replayed encrypted frames are rejected", async (t) => {
  let { a, b } = await pair(t)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let original = a.socket.write.bind(a.socket)
  let captured
  a.socket.write = (data) => {
    captured = Buffer.from(data)
    return original(data)
  }
  let received = once(b, "message")
  a.send({ type: "sample" })
  await received
  let failure = once(b, "fault")
  original(captured)
  await failure
})
test("pairing key validation", () => {
  assert.throws(() => parseKey("password"))
  assert.equal(parseKey("a".repeat(64)).length, 32)
})
test("portable path policy rejects traversal and Windows reserved names", () => {
  for (let name of ["../escape", "/absolute", "a/../../b", "a\\b", "CON.txt", "a:", "a.", "a//b", "a\0b"])
    assert.throws(() => safeRelative(name), name)
  assert.deepEqual(safeRelative("Photos/夏.png"), ["Photos", "夏.png"])
})
test("file manifest preserves empty directories and rejects symlinks", (t) => {
  let root = temporary(t)
  fs.mkdirSync(path.join(root, "folder/empty"), { recursive: true })
  fs.writeFileSync(path.join(root, "folder/file.txt"), "hello")
  assert.equal(prepareFiles([path.join(root, "folder")]).entries.length, 3)
  fs.symlinkSync(path.join(root, "folder/file.txt"), path.join(root, "link"))
  assert.throws(() => prepareFiles([path.join(root, "link")]), /symlink/)
  assert.throws(() => prepareFiles([path.join(root, "folder")], 2), /limit/)
})
test("files stream intact including multi-chunk data and empty directories", async (t) => {
  let root = temporary(t),
    source = path.join(root, "source")
  fs.mkdirSync(path.join(source, "empty"), { recursive: true })
  let bytes = randomBytes(700000)
  fs.writeFileSync(path.join(source, "bytes.bin"), bytes)
  fs.writeFileSync(path.join(source, "zero"), "")
  let receiver = new Receiver(path.join(root, "received"))
  let result
  await sendBundle(
    {
      sendAsync: async (message) => {
        result = receiver.handle(message) ?? result
      },
    },
    prepareFiles([source]),
  )
  assert.deepEqual(fs.readFileSync(path.join(result.content.paths[0], "bytes.bin")), bytes)
  assert.equal(fs.statSync(path.join(result.content.paths[0], "empty")).isDirectory(), true)
})
test("text and image payloads round-trip without file reference leakage", async (t) => {
  let receiver = new Receiver(temporary(t))
  for (let snapshot of [
    { kind: "text", text: "Hello\n世界" },
    { kind: "image", data: randomBytes(900000).toString("base64") },
  ]) {
    let result
    await sendBundle(
      {
        sendAsync: async (message) => {
          result = receiver.handle(message) ?? result
        },
      },
      prepareContent(snapshot),
    )
    let { paths, ...content } = result.content
    assert.deepEqual(content, snapshot)
    if (snapshot.kind === "image") {
      assert.match(path.basename(paths[0]), /^(mac|pc)-screenshot-.*\.png$/)
      assert.deepEqual(fs.readFileSync(paths[0]), Buffer.from(snapshot.data, "base64"))
    }
  }
})
test("receiver rejects malicious manifests before writing", (t) => {
  let receiver = new Receiver(temporary(t), 100)
  let offer = (entries) => receiver.handle({ type: "offer", id: "a".repeat(36), kind: "files", entries })
  assert.throws(() => offer([{ path: "../escape", kind: "file", size: 1 }]))
  assert.throws(() => offer([{ path: "big", kind: "file", size: 101 }]))
  assert.throws(() => offer([{ path: "a/file", kind: "file", size: 1 }]))
  assert.throws(() =>
    offer([
      { path: "a", kind: "file", size: 0 },
      { path: "A", kind: "file", size: 0 },
    ]),
  )
})
test("incomplete or corrupt transfers never commit and abort removes partials", (t) => {
  let root = temporary(t),
    receiver = new Receiver(root),
    id = "a".repeat(36)
  receiver.handle({ type: "offer", id, kind: "files", entries: [{ path: "file", kind: "file", size: 3 }] })
  assert.throws(() => receiver.handle({ type: "commit", id }), /Incomplete/)
  receiver.handle({ type: "chunk", id, index: 0, offset: 0, data: Buffer.from("abc").toString("base64") })
  assert.throws(() => receiver.handle({ type: "file-end", id, index: 0, sha256: "wrong" }), /integrity/)
  receiver.abort()
  assert.deepEqual(fs.readdirSync(root), [])
})
test("two real TCP sessions synchronize new copies without echoing or publishing old clipboard", async (t) => {
  let { a, b } = await pair(t)
  let left = new FakeClipboard(),
    right = new FakeClipboard()
  let root = temporary(t)
  let leftLog = [], rightLog = []
  let sa = new ClipboardHub(left, { cache: path.join(root, "a"), log: (line) => leftLog.push(line) })
  sa.attach(a)
  let sb = new ClipboardHub(right, { cache: path.join(root, "b"), log: (line) => rightLog.push(line) })
  sb.attach(b)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  await until(() => sa.revision && sb.revision)
  assert.equal(left.writes + right.writes, 0)
  left.copy({ kind: "text", text: "Across the wire" })
  await until(() => right.content.text === "Across the wire")
  assert.ok(leftLog.some((line) => line.startsWith("Preparing clipboard:")))
  await new Promise((resolve) => setTimeout(resolve, 650))
  assert.equal(left.writes, 0)
  assert.equal(right.writes, 1)
  right.copy({ kind: "text", text: "Return trip" })
  await until(() => left.content.text === "Return trip")
  assert.equal(left.writes, 1)
  assert.doesNotMatch([...leftLog, ...rightLog].join("\n"), /text\.txt|Return trip|Across the wire/)

  let file = path.join(root, "photo.jpg"), folder = path.join(root, "Album")
  fs.writeFileSync(file, "photo")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "nested.jpg"), "nested")
  left.copy({ kind: "files", paths: [file, folder] })
  await sa.poll()
  await until(() => right.content.kind === "files")
  assert.ok(leftLog.some((line) => line.startsWith("Preparing clipboard (photo.jpg, Album):")))
  assert.ok(rightLog.includes("Receiving files (photo.jpg, Album)…"))

  right.copy({ kind: "image", data: "YWJj" })
  await sb.poll()
  await until(() => left.content.kind === "image")
  let name = path.basename(left.content.paths[0])
  assert.ok(rightLog.some((line) => line.startsWith(`Preparing clipboard (${name}):`)))
  assert.ok(leftLog.includes(`Receiving image (${name})…`))
})

test("a new local copy during receipt is preserved", async (t) => {
  let root = temporary(t),
    clipboard = new FakeClipboard()
  let channel = new (await import("node:events")).EventEmitter()
  let messages = []
  channel.send = (message) => messages.push(message)
  let session = new ClipboardHub(clipboard, { cache: root, log() {} }).attach(channel)
  t.after(() => session.close())
  let bundle = prepareContent({ kind: "text", text: "remote text" })
  await sendBundle(
    {
      sendAsync: async (message) => {
        await session.receive(message)
        if (message.type === "offer") clipboard.copy({ kind: "text", text: "new local text" })
      },
    },
    bundle,
  )
  assert.equal(clipboard.content.text, "new local text")
  assert.equal(clipboard.writes, 0)
  assert.equal(messages[0].accepted, false)
  assert.deepEqual(fs.readdirSync(root), [])
})
test("disconnect removes an incomplete receive", async (t) => {
  let root = temporary(t),
    clipboard = new FakeClipboard()
  let channel = new (await import("node:events")).EventEmitter()
  let session = new ClipboardHub(clipboard, { cache: root, log() {} }).attach(channel)
  await session.receive({
    type: "offer",
    id: "a".repeat(36),
    kind: "files",
    entries: [{ path: "file", kind: "file", size: 100 }],
  })
  assert.equal(fs.readdirSync(root).length, 1)
  session.close()
  assert.deepEqual(fs.readdirSync(root), [])
  assert.equal(clipboard.writes, 0)
})

test("disconnect reports local shutdown separately from peer closure", async (t) => {
  let { a, b } = await pair(t)
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let localClosed = once(a, "close"),
    peerClosed = once(b, "close")
  a.close("Local SIGINT (Ctrl+C).")
  assert.equal((await localClosed)[0], "Local SIGINT (Ctrl+C).")
  assert.match((await peerClosed)[0], /Peer closed/)
})
test("disconnect retains local protocol failure reason", async (t) => {
  let { a, b } = await pair(t)
  a.on("fault", () => {})
  await Promise.all([once(a, "ready"), once(b, "ready")])
  let closed = once(a, "close")
  a.fail(new Error("diagnostic test failure"))
  assert.equal((await closed)[0], "Local connection failure: diagnostic test failure")
})

test("a burst of small files fits through one TCP session", async (t) => {
  let { a, b } = await pair(t)
  let root = temporary(t),
    clipboard = new FakeClipboard()
  let source = path.join(root, "many")
  fs.mkdirSync(source)
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(source, String(i)), String(i))
  let session = new ClipboardHub(clipboard, { cache: path.join(root, "received"), log() {} }).attach(b)
  t.after(() => session.close())
  await Promise.all([once(a, "ready"), once(b, "ready")])
  await sendBundle(a, prepareFiles([source]))
  await until(() => clipboard.writes === 1)
  let [directory] = clipboard.content.paths
  assert.equal(fs.readdirSync(directory).length, 100)
  assert.equal(fs.readFileSync(path.join(directory, "99"), "utf8"), "99")
})

test("custom selection limit also applies to text and images", () => {
  assert.throws(() => prepareContent({ kind: "text", text: "猫" }, 2), /limit/)
  assert.throws(() => prepareContent({ kind: "image", data: "YWJj" }, 2), /limit/)
})

test("terminal labels show side, peer platform and IP", () => {
  assert.equal(peerLabel("left", "darwin", "192.168.1.2"), "[left:Mac:192.168.1.2]")
  assert.equal(peerLabel("left2", "win32", "::ffff:192.168.1.3"), "[left2:PC:192.168.1.3]")
  assert.equal(peerLabel("right", "linux", "fd00::4"), "[right:Linux:fd00::4]")
  assert.equal(peerLabel("left", undefined, "10.0.0.2"), "[left:Unknown:10.0.0.2]")
  assert.equal(peerLabel("left", "unknown", undefined), "[left:Unknown:Unknown]")
})

test("side names are unique until disconnect, including the implicit left", async (t) => {
  let sides = new ServerSides()
  for (let name of ["left", "right", "top", "bottom"]) assert.equal(sideEdge(name), name)
  assert.equal(sideEdge("left2"), "left")
  for (let bad of ["", "back", "left\nremove 1", "right ", "top".repeat(12), 42]) assert.equal(sideEdge(bad), undefined)
  let first = await pair(t, undefined, undefined, undefined, sides)
  await once(first.a, "ready")
  assert.equal(first.a.side, "left")
  assert.equal(first.a.peerPlatform, process.platform)
  assert.equal(first.b.peerPlatform, process.platform)
  let duplicate = await pair(t, undefined, "receive", "send", sides, "left")
  let ready = false
  duplicate.b.on("ready", () => { ready = true })
  let [error, retryable] = await once(duplicate.a, "fault")
  assert.match(error.message, /left.*in use.*--side/)
  assert.equal(retryable, false)
  assert.equal(ready, false)
  let received = once(first.b, "message")
  first.a.send({ type: "still-connected" })
  await received
  first.a.close()
  await once(first.b, "close")
  let replacement = await pair(t, undefined, undefined, undefined, sides, "left")
  await once(replacement.a, "ready")
  assert.equal(replacement.b.side, "left")
})

test("server broadcasts new copies and relays accepted text, images and folders without echo", async (t) => {
  let root = temporary(t)
  let sides = new ServerSides()
  let server = new FakeClipboard()
  let hub = new ClipboardHub(server, { cache: path.join(root, "server"), log() {} })
  async function join(side) {
    let { a, b } = await pair(t, undefined, undefined, undefined, sides, side)
    let clipboard = new FakeClipboard()
    let client = new ClipboardHub(clipboard, { cache: path.join(root, side), log() {} })
    let joined = false
    hub.attach(b, (line) => { if (line.startsWith("Paired")) joined = true })
    client.attach(a)
    await until(() => joined && client.revision)
    assert.equal(b.side, side)
    return { clipboard, client, a, b }
  }
  let left = await join("left")
  server.copy({ kind: "text", text: "before join" })
  let second = await join("left2")
  let right = await join("right")
  await until(() => left.clipboard.content.text === "before join")
  assert.equal(second.clipboard.writes + right.clipboard.writes, 0)
  server.copy({ kind: "text", text: "broadcast" })
  await hub.poll()
  let clients = [left, second, right]
  await until(() => clients.every(c => c.clipboard.content.text === "broadcast"))
  second.clipboard.copy({ kind: "text", text: "relay" })
  await second.client.poll()
  await until(() => [server, left.clipboard, right.clipboard].every(c => c.content.text === "relay"))
  await Promise.all([hub.poll(), ...clients.map(c => c.client.poll())])
  assert.deepEqual([server.writes, ...clients.map(c => c.clipboard.writes)], [1, 3, 1, 2])
  second.a.close()
  await once(second.b, "close")
  right.clipboard.copy({ kind: "image", data: "YWJj" })
  await right.client.poll()
  await until(() => left.clipboard.content.kind === "image")
  assert.equal(left.clipboard.content.data, "YWJj")
  assert.equal(path.basename(left.clipboard.content.paths[0]), path.basename(server.content.paths[0]))
  let folder = path.join(root, "album")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "x"), "photo")
  left.clipboard.copy({ kind: "files", paths: [folder] })
  await left.client.poll()
  await until(() => right.clipboard.content.kind === "files")
  assert.equal(fs.readFileSync(path.join(right.clipboard.content.paths[0], "x"), "utf8"), "photo")
})

test("one Mac helper routes input to the named client and survives peer loss", async (t) => {
  let sides = new ServerSides(), router = new InputRouter()
  let command = [process.execPath, "-e", `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      let [action, id, edge, name] = line.split(" ")
      if (action === "add") console.log(id + " move " + (name === "left" ? 1 : 2) + " 0")
      else console.log("2 key 65 1")
    })
  `]
  async function connect(side) {
    let { a, b } = await pair(t, undefined, "receive", "send", sides, side)
    let events = []
    a.on("control", event => events.push(event))
    await once(a, "ready")
    startControl(b, "left", { router, command, log() {} })
    a.send({ type: "control", event: "screen 800 600" })
    await until(() => events.length)
    return { a, events }
  }
  let first = await connect("left")
  let next = await connect("left2")
  assert.deepEqual(first.events, ["move 1 0"])
  assert.deepEqual(next.events, ["move 2 0"])
  first.a.close()
  await until(() => next.events.includes("key 65 1"))
})
