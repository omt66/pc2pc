import test from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Windows Shell recognizes a text file and a multi-item selection", { skip: process.platform !== "win32" }, () => {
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
    } finally { [IO.Directory]::Delete($root, $true) }
  `], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: "" })
})
