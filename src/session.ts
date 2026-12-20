import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Receiver, prepareContent, sendBundle } from "./transfer.ts"

import type { Clipboard, Content, Message, Offer } from "./types.ts"
import type { SecureChannel } from "./secure-channel.ts"

function transferLabel({ kind, entries }: Pick<Offer, "kind" | "entries">, label: string = kind) {
  if (kind === "text") return label
  let names = entries
    .filter((entry) => !entry.path.includes("/"))
    .map((entry) => entry.path.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�"))
  return `${label} (${names.join(", ")})`
}

type Bundle = ReturnType<typeof prepareContent>
type Options = {
  cache: string
  limit?: number
  log?: (message: string) => void
}

// One watcher per desktop. Only clipboard operations are serialized. Each
// connection streams its own transfers independently of the other sockets.
export class ClipboardHub {
  private clipboard: Clipboard
  private peers = new Set<ClipboardSession>()
  private queue = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private origin = randomUUID()
  readonly options: Options
  readonly log: (message: string) => void
  revision?: string

  constructor(clipboard: Clipboard, options: Options) {
    this.clipboard = clipboard
    this.options = options
    this.log = options.log ?? console.log
  }
  attach(channel: SecureChannel, log = this.log) {
    return new ClipboardSession(channel, this, log)
  }
  private run<T>(task: () => Promise<T>) {
    let result = this.queue.then(task)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }
  join(peer: ClipboardSession) {
    return this.run(async () => {
      // Send any unobserved local change to existing peers before adding a
      // newcomer. Joining must never publish the existing clipboard to it.
      await this.check()
      if (peer.closed) return
      this.peers.add(peer)
      peer.log("Paired. New copies will synchronize. Press Ctrl+C here to stop.")
      this.schedule()
    })
  }
  leave(peer: ClipboardSession) {
    this.peers.delete(peer)
    if (!this.peers.size) {
      clearTimeout(this.timer)
      this.timer = undefined
      this.revision = undefined
    }
  }
  private schedule() {
    if (!this.peers.size || this.timer) return
    this.timer = setTimeout(async () => {
      try {
        await this.poll()
      } catch (error) {
        this.log(`Clipboard: ${error instanceof Error ? error.message : error}`)
      } finally {
        this.timer = undefined
        this.schedule()
      }
    }, 300)
  }
  poll() {
    return this.run(() => this.check())
  }
  private async check() {
    let snapshot = await this.clipboard.read(this.revision)
    if (snapshot.revision === this.revision) return
    this.revision = snapshot.revision
    if (!this.peers.size || snapshot.origin || snapshot.kind === "empty" || snapshot.kind === "unchanged") return
    this.broadcast(snapshot as Content)
  }
  private broadcast(content: Content, source?: ClipboardSession) {
    // Cancel any older upload back to the sender.
    source?.enqueue(undefined)
    if (!this.peers.size || (source && this.peers.size === 1 && this.peers.has(source))) return
    let bundle: Bundle | undefined
    try {
      bundle = prepareContent(content, this.options.limit)
      if (source && content.kind === "image" && content.paths?.length)
        bundle.entries[0].path = path.basename(content.paths[0])
    } catch (error) {
      this.log(`Transfer: ${error instanceof Error ? error.message : error}`)
    }
    for (let peer of this.peers) if (peer !== source) peer.enqueue(bundle)
  }
  currentRevision() {
    return this.run(async () => (await this.clipboard.read()).revision)
  }
  publish(source: ClipboardSession, content: Content, expectedRevision: string) {
    return this.run(async () => {
      let current = await this.clipboard.read()
      if (source.closed || current.revision !== expectedRevision) return false
      let response = await this.clipboard.write({ ...content, origin: this.origin, expectedRevision })
      if (response.skipped) return false
      this.revision = response.revision
      this.broadcast(content, source)
      return true
    })
  }
}

class ClipboardSession {
  private channel: SecureChannel
  private hub: ClipboardHub
  readonly log: (message: string) => void
  private receiver: Receiver
  private generation = 0
  closed = false
  private sending?: Promise<boolean>
  private pending?: Bundle
  private receiveRevision?: string

  constructor(channel: SecureChannel, hub: ClipboardHub, log: (message: string) => void) {
    this.channel = channel
    this.hub = hub
    this.log = log
    this.receiver = new Receiver(hub.options.cache, hub.options.limit)
    channel.on("message", (message: Message) => {
      channel.pause()
      this.receive(message)
        .then(() => {
          if (!this.closed) channel.resume()
        })
        .catch((error) => channel.fail(error))
    })
    channel.on("close", () => this.close())
    channel.once("ready", () => hub.join(this).catch((error) => channel.fail(error)))
  }
  enqueue(bundle?: Bundle) {
    ++this.generation
    this.pending = bundle
    if (this.sending || !bundle) return
    this.sending = this.upload()
  }
  async preparePaste() {
    // Flush a copy made since the last poll. The receiver processes the commit
    // before reading the following paste event from the same channel.
    await this.hub.poll()
    let generation = this.generation
    let sent = this.sending ? await this.sending : true
    return sent && generation === this.generation && !this.closed
  }
  private async upload() {
    let sent = false
    while (this.pending && !this.closed) {
      let bundle = this.pending
      this.pending = undefined
      let generation = this.generation
      try {
        this.log(`${transferLabel(bundle, "Preparing clipboard")}: ${(bundle.total / 1024 / 1024).toFixed(1)} MiB`)
        await sendBundle(this.channel, bundle, () => this.closed || generation !== this.generation)
        sent = true
      } catch (error) {
        sent = false
        this.log(`Transfer: ${error instanceof Error ? error.message : error}`)
      }
    }
    this.sending = undefined
    return sent
  }
  async receive(message: Message) {
    if (this.closed) return
    if (message.type === "received") {
      this.log(message.accepted ? "Peer clipboard ready." : "Peer kept a newer local clipboard.")
      return
    }
    if (message.type === "offer") {
      this.receiveRevision = await this.hub.currentRevision()
      if (this.closed) return
    }
    let result = this.receiver.handle(message)
    if (message.type === "offer") this.log(`Receiving ${transferLabel(message)}…`)
    if (!result) return
    let accepted = false
    try {
      accepted = await this.hub.publish(this, result.content, this.receiveRevision!)
    } finally {
      if (!accepted || result.content.kind === "text") fs.rmSync(result.directory, { recursive: true, force: true })
    }
    if (!this.closed) this.channel.send({ type: "received", id: result.id, accepted })
    if (accepted) this.log("Clipboard ready—paste normally in your destination application.")
  }
  close() {
    this.closed = true
    this.hub.leave(this)
    this.receiver.abort()
  }
}
