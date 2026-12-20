# pc2pc

Safely sync clipboard text, images, files and folders across computers on the same network.

![One keyboard and mouse control a Windows laptop on the left, a MacBook Pro in the center, and a Linux laptop on the right.](docs/pc2pc.jpg)

## Setup on each computer

pc2pc is available on [npm](https://www.npmjs.com/package/pc2pc). Use Node.js 26.15.1+ on each computer. The npm package includes prebuilt helpers for Apple silicon and Intel Macs.

Run this command on each computer to install pc2pc globally.

```sh
npm i -g pc2pc
```

To install from source, run `nvm use` (if you use nvm) and `npm link` in the repository root. On macOS, install Xcode Command Line Tools and run `npm run build:mac`.

- **Windows** — Use Windows PowerShell 5.1.
- **Linux** — Install `wl-clipboard` (Wayland) or `xclip` (X11). For saved pairing, install `secret-tool` and enable a desktop keyring.

If `wl-paste --list-types` fails or hangs at startup on Wayland, pc2pc tries `xclip` when `DISPLAY` is set. Install `xclip` alongside `wl-clipboard` to enable this fallback. Run pc2pc from a terminal in your desktop session.

## Connect

Run `pc2pc` on the server. On each client, use the server’s displayed IP and a unique position relative to the server. For example, run one command per client.

```sh
pc2pc connect <your-IP>                 # left
pc2pc connect <your-IP> --side right.   # right
pc2pc connect <your-IP> --side left2.   # left (2nd)
```

Names start with `left`, `right`, `top` or `bottom`. You can append letters, digits, hyphens or underscores, up to 32 characters total. Omitting `--side` defaults to `left` unless the server sets a different default with `--control`. If the name is in use, choose another. Disconnecting frees the name.

Enter the same passphrase (5–12 characters) on all computers. After **Paired**, copy and paste normally. The pairing key is saved for next time. Use `--reset` on each computer to change it.

**All new copies, including passwords, sync to the server and every connected client.** Use trusted computers. Joining does not send existing clipboard contents. If the server is offline, clients retry every 5 seconds. Press Ctrl+C on a client to stop reconnecting.

## Mouse and keyboard

A **Windows server** shares its mouse and keyboard with Windows and Mac clients by default. Linux clients opt in with `--allow-control`. Update both computers and restart pc2pc. For a client to the right of the server, run the following on the client.

- **Windows or Mac** — `pc2pc connect <PC-IP> --side right`
- **Linux** — `pc2pc connect <PC-IP> --side right --allow-control` and approve the desktop access prompt.

Move past the outside edge of the server displays to enter the client. You can still cross between server monitors normally. Move back across the same boundary or press **Esc** on the server to return. Clicks, dragging and scrolling follow the mouse. On Windows and Linux clients, **Ctrl** stays **Ctrl** and the **Windows key** acts as Windows or Super.

On a **Mac client**, allow the terminal or `pc2pc-control` under **System Settings → Privacy & Security → Accessibility** and reconnect if prompted. **Ctrl** maps to **Command**, **Alt** to **Option**, and the **Windows key** to **Control**. For example, **Ctrl+Z** undoes and **Ctrl+Shift+Z** redoes.

For **three-finger drag** on a Windows Precision Touchpad, place the pointer over a window title bar or selection on the client, slide three fingers together, then lift to drop. If Windows switches apps, set **Settings → Bluetooth & devices → Touchpad → Three-finger gestures → Swipes** to **Nothing**. This setting also applies when using the PC locally.

Click the destination and press **Ctrl+V** to paste. For large transfers, wait for **Peer clipboard ready** before pasting. Use `--clipboard-only` on either computer to disable control.

A **Mac server** routes mouse and keyboard input to Windows or opted-in Linux clients.

With multiple displays in Windows **Extend** mode, the Mac treats the PC as one desktop. For example, if the PC is on the left, you enter its rightmost monitor and can move across to the others. Reconnect the PC after changing the display layout or resolution.

On either server, clients sharing an edge split it into equal sections in name order, from top to bottom or left to right. For example, with `left` and `left2`, the upper half leads to `left` and the lower half to `left2`. Clipboard-only clients do not take up screen space.

While controlling Windows or Linux from a Mac, **Command** acts as **Ctrl** for all shortcuts, including Cmd+Z for undo and Cmd+C for copy. It no longer sends the Windows or Super key. Press Esc to return to the Mac.

Windows clients accept control by default. Linux control uses Node’s experimental `node:ffi` with the system GIO library (`libgio-2.0.so.0`) and requires the RemoteDesktop and ScreenCast portals. Run `pc2pc connect <host> --allow-control`, select a monitor and allow keyboard and pointer access. The portal supplies the monitor dimensions. pc2pc does not transmit screen images.

Run `pc2pc -v` or `pc2pc --version` for the version and host OS, `pc2pc --help` for options, `npm test` for tests, or `npm run build` for a standalone `dist` folder. Keep its files together.

[MIT](LICENSE)
