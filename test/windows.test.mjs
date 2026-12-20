import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Windows Shell recognizes files, multi-item selections and clipboard images as PNG files", { skip: process.platform !== "win32" }, () => {
  // Set PC2PC_TEST_CLIPBOARD=1 on a disposable desktop to also test after OleFlushClipboard.
  execFileSync("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", `
    . ./native/windows/Clipboard.ps1
    Add-Type -Path ./test/WindowsFolder.cs
    $root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    try {
        $target = [IO.Directory]::CreateDirectory((Join-Path $root 'destination'))
        $folder = [IO.Directory]::CreateDirectory((Join-Path $root 'test folder'))
        $file = Join-Path $root 'example.txt'
        [IO.File]::WriteAllText($file, 'hello')
        $png = Join-Path $root 'pc-screenshot.png'
        $bytes = [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=')
        [IO.File]::WriteAllBytes($png, $bytes)
        $paths = New-Object System.Collections.Specialized.StringCollection
        foreach ($group in @(@($png), @($file), @($file, $folder.FullName))) {
            $paths.Clear()
            $paths.AddRange([string[]]$group)
            $data = New-Object System.Windows.Forms.DataObject
            Add-CopyEffect $data
            $data.SetData($marker, 'test-origin')
            $selection = [ShellFiles]::Selection($paths, $data)
            try {
                $view = [System.Windows.Forms.DataObject]::new($selection)
                Assert-FileSelection $view $paths
                [WindowsFolder]::AssertCopy($target.FullName, $selection)
                if ($view.GetData($marker) -ne 'test-origin') { throw 'Missing origin marker' }
            } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($selection) }
            if ($env:PC2PC_TEST_CLIPBOARD -eq '1') {
                [void][ShellFiles]::Publish($paths, $data, $null)
                $published = [System.Windows.Forms.Clipboard]::GetDataObject()
                Assert-FileSelection $published $paths
                [WindowsFolder]::AssertCopy($target.FullName, $published)
            }
        }

        $paths.Clear()
        [void]$paths.Add($png)
        $stream = [IO.MemoryStream]::new($bytes)
        $bitmap = [System.Drawing.Image]::FromStream($stream)
        try {
            $data = New-Object System.Windows.Forms.DataObject
            Add-CopyEffect $data
            Add-ClipboardImage $data $stream $bitmap
            $data.SetData($marker, 'test-origin')
            $selection = [ShellFiles]::Selection($paths, $data)
            try {
                $view = [System.Windows.Forms.DataObject]::new($selection)
                Assert-FileSelection $view $paths
                [WindowsFolder]::AssertCopy($target.FullName, $selection)
                if ($view.GetImage().Width -ne 2) { throw 'Missing bitmap' }
                if ([Convert]::ToBase64String($view.GetData('PNG', $false).ToArray()) -ne
                    [Convert]::ToBase64String($bytes)) { throw 'Incorrect PNG data' }
            } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($selection) }
        } finally { $bitmap.Dispose(); $stream.Dispose() }
    } finally { [IO.Directory]::Delete($root, $true) }
  `], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: "" })
})
