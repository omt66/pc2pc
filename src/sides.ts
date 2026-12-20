import type { SecureChannel } from "./secure-channel.ts"

export let opposite = new Map([["left", "right"], ["right", "left"], ["top", "bottom"], ["bottom", "top"]])

export function sideEdge(name: unknown) {
  if (typeof name !== "string" || name.length > 32) return
  return /^(left|right|top|bottom)[a-zA-Z0-9_-]*$/.exec(name)?.[1]
}

let platformNames = new Map([["darwin", "Mac"], ["win32", "PC"], ["linux", "Linux"]])

export function peerLabel(side: string, platform: string | undefined, address: string | undefined) {
  let name = platformNames.get(platform ?? "") ?? "Unknown"
  let ip = address?.replace(/^::ffff:(?=\d+\.)/i, "") ?? "Unknown"
  return `[${side}:${name}:${ip}]`
}

export class ServerSides {
  private occupied = new Set<string>()
  private receiving = false

  // Called synchronously after authentication so racing requests cannot
  // both claim a side. Clipboard-only connections also occupy their side.
  claim(channel: SecureChannel, side: string, peerControl: unknown) {
    if (!sideEdge(side)) throw new Error("Invalid client side.")
    if (this.occupied.has(side)) return false
    this.occupied.add(side)
    // A receiving server has only one desktop for incoming input.
    let receive = channel.control === "receive" && peerControl === "send" && !this.receiving
    if (receive) this.receiving = true
    else if (channel.control === "receive") channel.control = undefined
    channel.once("close", () => {
      this.occupied.delete(side)
      if (receive) this.receiving = false
    })
    return true
  }
}
