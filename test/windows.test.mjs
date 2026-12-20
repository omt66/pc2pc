import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Windows Shell recognizes a text file and a multi-item selection", { skip: process.platform !== "win32" }, () => {
  // Use an in-memory data object without FileDrop so the Shell must read
  // the ID list. Leave the user's clipboard untouched.
  execFileSync("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", `
    . ./native/windows/Clipboard.ps1
    $root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    try {
        $folder = [IO.Directory]::CreateDirectory((Join-Path $root 'test folder'))
        $file = Join-Path $root 'example.txt'
        [IO.File]::WriteAllText($file, 'hello')
        $paths = New-Object System.Collections.Specialized.StringCollection
        foreach ($path in $file, $folder.FullName) {
            [void]$paths.Add($path)
            $selection = [ShellFiles]::Selection($paths)
            try {
                $data = New-Object System.Windows.Forms.DataObject
                $data.SetData('Shell IDList Array', $false, $selection)
                [ShellFiles]::Verify($data)
            } finally { $selection.Dispose() }
        }
    } finally { [IO.Directory]::Delete($root, $true) }
  `], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: "" })
})
