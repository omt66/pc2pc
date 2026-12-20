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
[void][System.Windows.Forms.Application]::OleRequired()
Add-Type @'
using System;
using System.Collections.Specialized;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class ClipboardRevision {
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
public static class ShellFiles {
    public const string Format = "Shell IDList Array";
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHParseDisplayName(string path, IntPtr context, out IntPtr id, uint flags, out uint attrs);
    [DllImport("shell32.dll")] static extern IntPtr ILFindLastID(IntPtr id);
    [DllImport("shell32.dll")]
    static extern int SHCreateDataObject(IntPtr parent, uint count, IntPtr[] children,
        IDataObject inner, ref Guid iid, out IDataObject selection);
    [DllImport("ole32.dll")] static extern int OleSetClipboard(IDataObject data);
    [DllImport("ole32.dll")] static extern int OleFlushClipboard();

    // Let the Shell own the selection. The inner object supplies CF_HDROP,
    // Preferred DropEffect, our origin marker and any bitmap formats.
    public static IDataObject Selection(StringCollection paths, IDataObject inner) {
        string folder = Path.GetDirectoryName(paths[0]);
        IntPtr parent = IntPtr.Zero;
        var ids = new IntPtr[paths.Count];
        var children = new IntPtr[paths.Count];
        try {
            uint attrs;
            Marshal.ThrowExceptionForHR(SHParseDisplayName(folder, IntPtr.Zero, out parent, 0, out attrs));
            for (int i = 0; i < paths.Count; i++) {
                if (Path.GetDirectoryName(paths[i]) != folder)
                    throw new InvalidDataException("Expected one staging folder.");
                Marshal.ThrowExceptionForHR(SHParseDisplayName(paths[i], IntPtr.Zero, out ids[i], 0, out attrs));
                children[i] = ILFindLastID(ids[i]);
            }
            Guid iid = typeof(IDataObject).GUID;
            IDataObject selection;
            Marshal.ThrowExceptionForHR(SHCreateDataObject(parent, (uint)children.Length, children,
                inner, ref iid, out selection));
            return selection;
        } finally {
            foreach (IntPtr id in ids) Marshal.FreeCoTaskMem(id);
            Marshal.FreeCoTaskMem(parent);
        }
    }

    // Explorer or a clipboard listener may briefly hold the clipboard open.
    static bool RetryClipboard(Func<int> operation, string expectedRevision = null) {
        for (int attempt = 0; ; attempt++) {
            if (!String.IsNullOrEmpty(expectedRevision) &&
                expectedRevision != ClipboardRevision.GetClipboardSequenceNumber().ToString()) return false;
            int hr = operation();
            if (hr >= 0) return true;
            if (attempt == 10) Marshal.ThrowExceptionForHR(hr);
            System.Threading.Thread.Sleep(100);
        }
    }

    public static bool Publish(StringCollection paths, IDataObject inner, string expectedRevision) {
        IDataObject selection = Selection(paths, inner);
        try {
            if (!RetryClipboard(() => OleSetClipboard(selection), expectedRevision)) return false;
            // Our STA blocks on stdin between requests. Render all formats now
            // so Explorer never needs to call back into a blocked helper.
            RetryClipboard(OleFlushClipboard);
        } finally { Marshal.ReleaseComObject(selection); }
        return true;
    }

    [DllImport("shell32.dll")]
    static extern int SHCreateShellItemArrayFromDataObject(
        IDataObject data, ref Guid iid, out IntPtr items);
    public static void Verify(IDataObject data) {
        Guid iid = new Guid("b63ea76d-1f85-456f-a19c-48159efa858b"); // IShellItemArray
        IntPtr items;
        Marshal.ThrowExceptionForHR(SHCreateShellItemArrayFromDataObject(data, ref iid, out items));
        Marshal.Release(items);
    }
}
'@
function Add-FileSelection($data, $paths) {
    $data.SetFileDropList($paths)
    # DROPEFFECT_COPY, stored as a DWORD.
    $effect = [IO.MemoryStream]::new([BitConverter]::GetBytes([uint32]1))
    $data.SetData('Preferred DropEffect', $false, $effect)
}

function Add-ClipboardImage($data, $paths, $stream, $bitmap) {
    # Advertise the file copy before the pixels, without SetImage's
    # auto-converted formats competing with the Shell selection.
    if ($null -ne $paths) { Add-FileSelection $data $paths }
    $stream.Position = 0
    $data.SetData('PNG', $false, $stream)
    $data.SetData([System.Windows.Forms.DataFormats]::Bitmap, $false, $bitmap)
}

function Assert-FileSelection($clipboard, $paths) {
    [ShellFiles]::Verify($clipboard)
    if (-not $clipboard.GetDataPresent([ShellFiles]::Format, $false)) {
        throw 'Windows clipboard is missing the Explorer file selection'
    }
    $effect = $clipboard.GetData('Preferred DropEffect', $false)
    if ($effect -isnot [IO.MemoryStream] -or $effect.Length -lt 4 -or
        [BitConverter]::ToUInt32($effect.ToArray(), 0) -ne 1) {
        throw 'Windows clipboard is missing the Explorer copy operation'
    }
    $published = $clipboard.GetFileDropList()
    if ($published.Count -ne $paths.Count) {
        throw "Windows clipboard file list verification failed: expected $($paths.Count), got $($published.Count)"
    }
    for ($i = 0; $i -lt $paths.Count; $i++) {
        if ($published[$i] -cne $paths[$i] -or -not (Test-Path -LiteralPath $published[$i])) {
            throw 'Windows clipboard contains an incorrect or missing staged file'
        }
    }
}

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
            $paths = $null
            try {
                if ($content.kind -eq 'files' -or ($content.kind -eq 'image' -and $content.paths)) {
                    $paths = New-Object System.Collections.Specialized.StringCollection
                    foreach ($path in $content.paths) {
                        if (-not (Test-Path -LiteralPath $path)) { throw 'Missing staged file' }
                        [void]$paths.Add([System.IO.Path]::GetFullPath([string]$path))
                    }
                    if ($paths.Count -eq 0) { throw 'No staged files to publish' }
                }
                switch ($content.kind) {
                    'text' { $data.SetText([string]$content.text) }
                    'files' { Add-FileSelection $data $paths }
                    'image' {
                        $bytes = [Convert]::FromBase64String($content.data)
                        $stream = [IO.MemoryStream]::new($bytes)
                        $bitmap = [System.Drawing.Image]::FromStream($stream)
                        Add-ClipboardImage $data $paths $stream $bitmap
                    }
                    default { throw 'Unsupported clipboard kind' }
                }
                $data.SetData($marker, [string]$content.origin)
                if ($null -ne $paths) {
                    if ([ShellFiles]::Publish($paths, $data, $content.expectedRevision)) {
                        Assert-FileSelection ([System.Windows.Forms.Clipboard]::GetDataObject()) $paths
                    } else {
                        $response.skipped = $true
                    }
                } elseif ($null -ne $content.expectedRevision -and $content.expectedRevision -ne [string][ClipboardRevision]::GetClipboardSequenceNumber()) {
                    $response.skipped = $true
                } else {
                    [System.Windows.Forms.Clipboard]::SetDataObject($data, $true, 10, 100)
                }
            } finally {
                if ($null -ne $bitmap) { $bitmap.Dispose() }
                if ($null -ne $stream) { $stream.Dispose() }
            }
            $response.revision = [string][ClipboardRevision]::GetClipboardSequenceNumber()
        } else { throw 'Unknown operation' }
    } catch { $response.error = $_.Exception.Message }
    [Console]::WriteLine(($response | ConvertTo-Json -Compress -Depth 8))
}
