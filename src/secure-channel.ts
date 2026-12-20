import { sideEdge, type ServerSides } from "./sides.ts"
import type { Socket } from "node:net"
import { EventEmitter } from "node:events"
import { randomBytes, hkdfSync, createCipheriv, createDecipheriv } from "node:crypto"

export const MAX_FRAME = 2 * 1024 * 1024
let MAGIC = Buffer.from("P2P1")
let HELLO_SIZE = 37
export function parseKey(value: string) {
  if (!/^[a-f0-9]{64}$/i.test(value ?? "")) throw new Error("Pairing key must be 64 hexadecimal characters.")
  return Buffer.from(value, "hex")
}

export type ControlRole = "send" | "receive" | "send-mouse" | "receive-mouse"

// A fresh salt per endpoint produces independent directional keys per connection.
// AEAD sequence numbers reject reordering/replays; the role byte blocks reflection.
export class SecureChannel extends EventEmitter {
  socket: Socket
  readonly isClient: boolean
  private key: Buffer
  private hello: Buffer
  private txSequence = 0n
  private rxSequence = 0n
  private pending: Buffer = Buffer.alloc(0)
  private txKey?: Buffer
  private rxKey?: Buffer
  private authenticated = false
  private peerEnded = false
  private closeReason?: string
  private paused = false
  private sides?: ServerSides
  windowsInput = false
  side?: string
  peerPlatform?: string
  control?: ControlRole

  constructor(
    socket: Socket,
    key: Buffer,
    initiator: boolean,
    control?: ControlRole,
    options: { side?: string; sides?: ServerSides } = {},
  ) {
    super()
    this.socket = socket
    this.isClient = initiator
    this.control = control
    this.side = options.side
    if (!initiator) this.sides = options.sides
    this.hello = Buffer.concat([MAGIC, Buffer.from([initiator ? 1 : 0]), randomBytes(32)])
    this.key = key
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 10000)
    socket.setTimeout(15000, () => this.fail(new Error("Peer handshake or connection timed out."), true))
    socket.on("data", (data) => {
      try {
        if (typeof data === "string") throw new Error("Encrypted sockets require binary data.")
        this.consume(data)
      } catch (error) {
        this.fail(error)
      }
    })
    socket.on("end", () => {
      this.peerEnded = true
    })
    socket.on("error", (error) => {
      let { code } = error as NodeJS.ErrnoException
      this.closeReason = `Socket error${code ? ` (${code})` : ""}: ${error.message}`
      this.emit("fault", error, true)
    })
    socket.on("close", (hadError) =>
      this.emit(
        "close",
        this.closeReason ??
          (this.peerEnded
            ? "Peer closed the TCP connection (remote process exit or shutdown)."
            : hadError
              ? "TCP connection closed after a socket error."
              : "TCP connection closed without a reported reason."),
      ),
    )
    socket.write(this.hello)
  }
  fail(error: unknown, retryable = false) {
    this.closeReason = `Local connection failure: ${error instanceof Error ? error.message : error}`
    this.emit("fault", error, retryable)
    this.socket.destroy()
  }
  pause() {
    this.paused = true
    this.socket.pause()
  }
  resume() {
    // A single read can contain many frames. Drain buffered frames before reading more.
    this.paused = false
    this.consume()
    if (!this.paused) this.socket.resume()
  }
  private offersWindowsInput() {
    return this.control === (this.isClient ? "receive" : "send-mouse")
  }
  private sendAuthentication() {
    this.send({
      type: "authenticate", version: 1, control: this.control, side: this.side,
      platform: process.platform, windowsInput: this.offersWindowsInput() || undefined,
    })
  }
  private consume(data?: Buffer) {
    if (data) this.pending = Buffer.concat([this.pending, data])
    if (!this.txKey) {
      if (this.pending.length < HELLO_SIZE) return
      let remote = this.pending.subarray(0, HELLO_SIZE)
      if (!remote.subarray(0, 4).equals(MAGIC) || remote[4] !== 1 - this.hello[4])
        throw new Error("Invalid peer handshake.")
      let client = this.hello[4] ? this.hello : remote
      let server = this.hello[4] ? remote : this.hello
      let salt = Buffer.concat([client, server])
      let derive = (label: string) =>
        Buffer.from(hkdfSync("sha256", this.key, salt, `pc2pc-bridge/v1/${label}`, 32))
      this.txKey = derive(this.hello[4] ? "client" : "server")
      this.rxKey = derive(this.hello[4] ? "server" : "client")
      this.pending = this.pending.subarray(HELLO_SIZE)
      if (!this.sides) this.sendAuthentication()
    }
    while (!this.paused && !this.socket.destroyed && this.pending.length >= 4) {
      let size = this.pending.readUInt32BE(0)
      if (size < 16 || size > MAX_FRAME) throw new Error("Invalid frame size.")
      if (this.pending.length < size + 4) return
      let frame = this.pending.subarray(4, size + 4)
      this.pending = this.pending.subarray(size + 4)
      let nonce = Buffer.alloc(12)
      nonce.writeBigUInt64BE(this.rxSequence++, 4)
      let decipher = createDecipheriv("aes-256-gcm", this.rxKey!, nonce)
      decipher.setAuthTag(frame.subarray(-16))
      let message
      try {
        message = JSON.parse(
          Buffer.concat([decipher.update(frame.subarray(0, -16)), decipher.final()]).toString("utf8"),
        )
      } catch (error) {
        // Let a client with a mismatched key detect authentication failure
        // instead of treating a silent close as a retryable network outage.
        if (!this.authenticated && this.sides) this.send({ type: "authenticate", version: 1 })
        throw error
      }
      if (!this.authenticated) {
        if (this.isClient && message.type === "side-taken" && sideEdge(message.side))
          throw new Error(`Connection name "${message.side}" is in use. Choose a different --side name.`)
        if (message.type !== "authenticate" || message.version !== 1)
          throw new Error("Authentication required.")
        if (this.sides) {
          let side = message.side ?? this.side ?? "left"
          if (!this.sides.claim(this, side, message.control)) {
            this.send({ type: "side-taken", side })
            this.closeReason = `Connection name "${side}" is in use.`
            this.pause()
            this.socket.destroySoon()
            return
          }
          this.side = side
          this.sendAuthentication()
        } else if (this.isClient && sideEdge(message.side)) this.side = message.side
        if (typeof message.platform === "string") this.peerPlatform = message.platform
        // Older peers advertise the same roles but cannot pair them together.
        this.windowsInput = this.offersWindowsInput() && message.windowsInput === true
        this.authenticated = true
        this.socket.setTimeout(0)
        this.emit("ready", message.control)
      } else if (message.type === "control") {
        if (!this.emit("control", message.event, message.clientSide, message.paste === true, message.shortcuts === true, message.keyboard === true))
          throw new Error("Remote control is disabled.")
      } else this.emit("message", message)
    }
  }
  send(message: object) {
    if (!this.txKey || this.socket.destroyed) throw new Error("Connection is not available.")
    let plain = Buffer.from(JSON.stringify(message))
    if (plain.length + 16 > MAX_FRAME) throw new Error("Message too large.")
    let nonce = Buffer.alloc(12)
    nonce.writeBigUInt64BE(this.txSequence++, 4)
    let cipher = createCipheriv("aes-256-gcm", this.txKey, nonce)
    let frame = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    let header = Buffer.alloc(4)
    header.writeUInt32BE(frame.length)
    return this.socket.write(Buffer.concat([header, frame]))
  }
  async sendAsync(message: object) {
    // Resolve only after the socket write is flushed; keeps file buffers bounded.
    if (this.send(message)) return
    await new Promise<void>((resolve, reject) => {
      let cleanup = () => {
        this.socket.off("drain", drained)
        this.socket.off("close", closed)
      }
      let drained = () => {
        cleanup()
        resolve()
      }
      let closed = () => {
        cleanup()
        reject(new Error("Disconnected during transfer."))
      }
      this.socket.once("drain", drained)
      this.socket.once("close", closed)
    })
  }
  close(reason = "Local shutdown requested.") {
    this.closeReason ??= reason
    this.socket.destroy()
  }
}
