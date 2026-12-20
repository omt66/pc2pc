import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Windows Shell recognizes files, multi-item selections and clipboard images as PNG files", { skip: process.platform !== "win32" }, () => {
  // Exercise the Shell object and its extra formats without replacing the user's clipboard.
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
            $data = New-Object System.Windows.Forms.DataObject
            Add-FileSelection $data $paths
            $data.SetData($marker, 'test-origin')
            $selection = [ShellFiles]::Selection($paths, $data)
            try {
                $view = [System.Windows.Forms.DataObject]::new($selection)
                Assert-FileSelection $view $paths
                if ($view.GetData($marker) -ne 'test-origin') { throw 'Missing origin marker' }
            } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($selection) }
        }

        $png = Join-Path $root 'pc-screenshot.png'
        $bytes = [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=')
        [IO.File]::WriteAllBytes($png, $bytes)
        $paths.Clear()
        [void]$paths.Add($png)
        $stream = [IO.MemoryStream]::new($bytes)
        $bitmap = [System.Drawing.Image]::FromStream($stream)
        try {
            $data = New-Object System.Windows.Forms.DataObject
            Add-ClipboardImage $data $paths $stream $bitmap
            $data.SetData($marker, 'test-origin')
            $selection = [ShellFiles]::Selection($paths, $data)
            try {
                $view = [System.Windows.Forms.DataObject]::new($selection)
                Assert-FileSelection $view $paths
                $formats = $view.GetFormats($false)
                $fileIndex = [array]::IndexOf($formats, 'FileDrop')
                if ($fileIndex -lt 0 -or $fileIndex -gt [array]::IndexOf($formats, 'Bitmap') -or
                    $fileIndex -gt [array]::IndexOf($formats, 'PNG')) { throw 'Expected file copy before image formats' }
                if ($view.GetImage().Width -ne 2) { throw 'Missing bitmap' }
                if ([Convert]::ToBase64String($view.GetData('PNG', $false).ToArray()) -ne
                    [Convert]::ToBase64String($bytes)) { throw 'Incorrect PNG data' }
            } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($selection) }
        } finally { $bitmap.Dispose(); $stream.Dispose() }
    } finally { [IO.Directory]::Delete($root, $true) }
  `], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: "" })
})
