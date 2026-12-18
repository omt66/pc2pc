import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import path from "node:path"
import { isSea } from "node:sea"

import type { Clipboard, Snapshot, Publication, Published } from "./types.ts"

type Response = Snapshot | Published
type Pending = {
  resolve: (response: Response) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function nativeCommand(platform = process.platform, control = false): [string, ...string[]] {
  let compiled = isSea()
  let root = compiled ? path.dirname(process.execPath) : path.dirname(import.meta.dirname)
  let helper = (directory: string, name: string) => path.join(root, compiled ? "" : directory, name)
  if (platform === "darwin") return [helper("build", control ? "pc2pc-control" : "pc2pc-bridge-clipboard")]
  if (platform === "linux" && control) {
    let entry = compiled ? [] : [path.join(root, "src", "cli" + path.extname(import.meta.filename))]
    return [process.execPath, ...entry, "--linux-control-helper"]
  }
  if (platform === "win32")
    return [
      "powershell.exe",
      "-NoProfile",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      helper("native/windows", control ? "Control.ps1" : "Clipboard.ps1"),
    ]
  throw new Error(`Unsupported clipboard platform: ${platform}`)
}

export class NativeClipboard implements Clipboard {
  private child: ReturnType<typeof spawn>
  private nextId = 1
  private requests = new Map<number, Pending>()
  private dead?: Error

  constructor(platform = process.platform, options: { isolated?: boolean } = {}) {
    let [command, ...args] = nativeCommand(platform)
    if (options.isolated && platform === "darwin") args.push("--isolated")
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    })
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let response
      try {
        response = JSON.parse(line)
      } catch {
        return
      }
      let pending = this.requests.get(response.id)
      if (!pending) return
      this.requests.delete(response.id)
      clearTimeout(pending.timer)
      response.error ? pending.reject(new Error(response.error)) : pending.resolve(response)
    })
    let fail = (error: Error) => {
      this.dead = error
      for (let pending of this.requests.values()) {
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      this.requests.clear()
    }
    this.child.on("error", fail)
    this.child.stdin!.on("error", fail)
    this.child.on("exit", () =>
      fail(new Error("Native clipboard helper exited.")),
    )
  }
  private request(command: object): Promise<Response> {
    if (this.dead) return Promise.reject(this.dead)
    let id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        this.requests.delete(id)
        reject(new Error("Native clipboard operation timed out."))
      }, 10000)
      this.requests.set(id, { resolve, reject, timer })
      this.child.stdin!.write(`${JSON.stringify({ ...command, id })}\n`)
    })
  }
  read(since?: string) {
    return this.request({ op: "read", since }) as Promise<Snapshot>
  }
  write(content: Publication) {
    return this.request({ op: "write", content }) as Promise<Published>
  }
  close() {
    this.child.kill()
  }
}
