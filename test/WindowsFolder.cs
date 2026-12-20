using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

// Ask the actual filesystem drop target whether it accepts a copy. Never Drop.
public static class WindowsFolder {
    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IDropTarget target);
    }

    [ComImport, Guid("00000122-0000-0000-c000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDropTarget {
        void DragEnter(IDataObject data, uint keys, long point, ref uint effect);
        void DragOver(uint keys, long point, ref uint effect);
        void DragLeave();
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

    public static void AssertCopy(string path, IDataObject data) {
        Guid iid = typeof(IShellItem).GUID;
        IShellItem folder;
        Marshal.ThrowExceptionForHR(SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out folder));
        try {
            Guid handler = new Guid("3981e225-f559-11d3-8e3a-00c04f6837d5"); // BHID_SFUIObject
            iid = typeof(IDropTarget).GUID;
            IDropTarget target;
            folder.BindToHandler(IntPtr.Zero, ref handler, ref iid, out target);
            try {
                uint effect = 1; // DROPEFFECT_COPY
                target.DragEnter(data, 9, 0, ref effect); // MK_LBUTTON | MK_CONTROL
                target.DragLeave();
                if ((effect & 1) == 0) throw new InvalidOperationException("Folder declined file copy");
            } finally { Marshal.ReleaseComObject(target); }
        } finally { Marshal.ReleaseComObject(folder); }
    }
}
