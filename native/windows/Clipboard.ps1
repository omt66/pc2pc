param([string]$Operation)
$ErrorActionPreference = 'Stop'
if ($Operation -in 'load-key', 'save-key') {
    Add-Type -AssemblyName System.Security
    $folder = Join-Path $env:LOCALAPPDATA 'pc2pc-bridge'
    $file = Join-Path $folder 'pairing.dpapi'
    $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($Operation -eq 'load-key') {
        if (Test-Path -LiteralPath $file) {
            $key = [System.Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, $scope)
            [Console]::WriteLine([Text.Encoding]::ASCII.GetString($key))
        }
    } else {
        $key = [Console]::ReadLine()
        if ($key -notmatch '^[0-9a-f]{64}$') { exit 1 }
        $data = [System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::ASCII.GetBytes($key), $null, $scope)
        [void][IO.Directory]::CreateDirectory($folder)
        [IO.File]::WriteAllBytes($file, $data)
    }
    exit 0
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Collections.Specialized;
using System.IO;
using System.Runtime.InteropServices;
public static class ClipboardRevision {
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
public static class ShellFiles {
    public const string Format = "Shell IDList Array";
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHParseDisplayName(string path, IntPtr context, out IntPtr id, uint flags, out uint attrs);
    [DllImport("shell32.dll")] static extern IntPtr ILFindLastID(IntPtr id);
    [DllImport("shell32.dll")] static extern int ILGetSize(IntPtr id);

    // Explorer's CIDA contains the staging folder's absolute PIDL followed
    // by one child PIDL per selected file or folder, with byte offsets.
    public static MemoryStream Selection(StringCollection paths) {
        string parent = Path.GetDirectoryName(paths[0]);
        var stream = new MemoryStream();
        var offsets = new int[paths.Count + 1];
        stream.Position = 4 * (1 + offsets.Length);
        for (int i = 0; i < offsets.Length; i++) {
            string path = i == 0 ? parent : paths[i - 1];
            if (i != 0 && Path.GetDirectoryName(path) != parent)
                throw new InvalidDataException("Expected one staging folder.");
            IntPtr id;
            uint attrs;
            Marshal.ThrowExceptionForHR(SHParseDisplayName(path, IntPtr.Zero, out id, 0, out attrs));
            try {
                IntPtr item = i == 0 ? id : ILFindLastID(id);
                byte[] bytes = new byte[ILGetSize(item)];
                Marshal.Copy(item, bytes, 0, bytes.Length);
                offsets[i] = checked((int)stream.Position);
                stream.Write(bytes, 0, bytes.Length);
            } finally { Marshal.FreeCoTaskMem(id); }
        }
        stream.Position = 0;
        var header = new BinaryWriter(stream);
        header.Write(paths.Count);
        foreach (int offset in offsets) header.Write(offset);
        stream.Position = 0;
        return stream;
    }

    [DllImport("shell32.dll")]
    static extern int SHCreateShellItemArrayFromDataObject(
        System.Runtime.InteropServices.ComTypes.IDataObject data, ref Guid iid, out IntPtr items);
    public static void Verify(System.Runtime.InteropServices.ComTypes.IDataObject data) {
        Guid iid = new Guid("b63ea76d-1f85-456f-a19c-48159efa858b"); // IShellItemArray
        IntPtr items;
        Marshal.ThrowExceptionForHR(SHCreateShellItemArrayFromDataObject(data, ref iid, out items));
        Marshal.Release(items);
    }
}
'@
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$marker = 'com.pc2pc-bridge.origin'
while ($null -ne ($line = [Console]::ReadLine())) {
    $response = @{}
    try {
        $request = $line | ConvertFrom-Json
        $response.id = $request.id
        if ($request.op -eq 'read') {
            $response.revision = [string][ClipboardRevision]::GetClipboardSequenceNumber()
            if ($request.since -eq $response.revision) {
                $response.kind = 'unchanged'
                [Console]::WriteLine(($response | ConvertTo-Json -Compress))
                continue
            }
            $response.kind = 'empty'
            $origin = [System.Windows.Forms.Clipboard]::GetData($marker)
            if ($null -ne $origin) { $response.origin = [string]$origin }
            if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
                $response.kind = 'files'
                $response.imageAvailable = [System.Windows.Forms.Clipboard]::ContainsImage()
                $response.paths = @([System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { [string]$_ })
            } elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {
                $image = [System.Windows.Forms.Clipboard]::GetImage()
                $stream = New-Object System.IO.MemoryStream
                try {
                    $image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
                    $response.kind = 'image'
                    $response.data = [Convert]::ToBase64String($stream.ToArray())
                } finally { $stream.Dispose(); $image.Dispose() }
            } elseif ([System.Windows.Forms.Clipboard]::ContainsText()) {
                $response.kind = 'text'
                $response.text = [System.Windows.Forms.Clipboard]::GetText()
            }
        } elseif ($request.op -eq 'write') {
            $content = $request.content
            $data = New-Object System.Windows.Forms.DataObject
            $bitmap = $null
            $stream = $null
            $dropEffect = $null
            $selection = $null
            $paths = $null
            try {
                switch ($content.kind) {
                    'text' { $data.SetText([string]$content.text) }
                    'files' { }
                    'image' {
                        $bytes = [Convert]::FromBase64String($content.data)
                        $stream = New-Object System.IO.MemoryStream(,$bytes)
                        $bitmap = [System.Drawing.Image]::FromStream($stream)
                        $data.SetImage($bitmap)
                    }
                    default { throw 'Unsupported clipboard kind' }
                }
                if ($content.kind -eq 'files' -or ($content.kind -eq 'image' -and $content.paths)) {
                    $paths = New-Object System.Collections.Specialized.StringCollection
                    foreach ($path in $content.paths) {
                        if (-not (Test-Path -LiteralPath $path)) { throw 'Missing staged file' }
                        [void]$paths.Add([System.IO.Path]::GetFullPath([string]$path))
                    }
                    if ($paths.Count -eq 0) { throw 'No staged files to publish' }
                    $data.SetFileDropList($paths)
                    $selection = [ShellFiles]::Selection($paths)
                    $data.SetData([ShellFiles]::Format, $false, $selection)
                    # Explorer's Shell copy operation: DROPEFFECT_COPY = 1.
                    $dropEffect = New-Object System.IO.MemoryStream
                    $effectBytes = [BitConverter]::GetBytes([uint32]1)
                    $dropEffect.Write($effectBytes, 0, $effectBytes.Length)
                    $dropEffect.Position = 0
                    $data.SetData('Preferred DropEffect', $false, $dropEffect)
                }
                $data.SetData($marker, [string]$content.origin)
                # Resolving Shell items can take time. Preserve a newer local copy.
                if ($null -ne $content.expectedRevision -and $content.expectedRevision -ne [string][ClipboardRevision]::GetClipboardSequenceNumber()) {
                    $response.skipped = $true
                    [Console]::WriteLine(($response | ConvertTo-Json -Compress))
                    continue
                }
                [System.Windows.Forms.Clipboard]::SetDataObject($data, $true, 10, 100)
                if ($null -ne $paths) {
                    $clipboard = [System.Windows.Forms.Clipboard]::GetDataObject()
                    if (-not $clipboard.GetDataPresent([ShellFiles]::Format, $false)) {
                        throw 'Windows clipboard is missing the Explorer file selection'
                    }
                    [ShellFiles]::Verify($clipboard)
                    $published = [System.Windows.Forms.Clipboard]::GetFileDropList()
                    if ($published.Count -ne $paths.Count) {
                        throw "Windows clipboard file list verification failed: expected $($paths.Count), got $($published.Count)"
                    }
                    for ($i = 0; $i -lt $paths.Count; $i++) {
                        if ($published[$i] -cne $paths[$i] -or -not (Test-Path -LiteralPath $published[$i])) {
                            throw 'Windows clipboard contains an incorrect or missing staged file'
                        }
                    }
                }
            } finally {
                if ($null -ne $bitmap) { $bitmap.Dispose() }
                if ($null -ne $stream) { $stream.Dispose() }
                if ($null -ne $dropEffect) { $dropEffect.Dispose() }
                if ($null -ne $selection) { $selection.Dispose() }
            }
            $response.revision = [string][ClipboardRevision]::GetClipboardSequenceNumber()
        } else { throw 'Unknown operation' }
    } catch { $response.error = $_.Exception.Message }
    [Console]::WriteLine(($response | ConvertTo-Json -Compress -Depth 8))
}
