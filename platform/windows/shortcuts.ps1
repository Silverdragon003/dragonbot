# Unicode shell links for the desktop and login entries.
function New-DragonShellLink {
    if(!('DragonBot.ShellLink' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

namespace DragonBot {
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLinkObject {}
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr findData, uint flags);
        void GetIDList(out IntPtr list);
        void SetIDList(IntPtr list);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int size);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int size);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short key);
        void SetHotkey(short key);
        void GetShowCmd(out int cmd);
        void SetShowCmd(int cmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr hwnd, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }
    public sealed class ShellLink : IDisposable {
        readonly IShellLinkW link = (IShellLinkW)new ShellLinkObject();
        public void Dispose() { Marshal.ReleaseComObject(link); }
        public string[] Read(string file) {
            ((IPersistFile)link).Load(file, 0);
            var path = new StringBuilder(32768);
            var args = new StringBuilder(32768);
            link.GetPath(path, path.Capacity, IntPtr.Zero, 4); // SLGP_RAWPATH, no interactive resolution
            link.GetArguments(args, args.Capacity);
            return new[]{path.ToString(),args.ToString()};
        }
        public void Save(string file,string target,string args,string icon,string description) {
            Save(file,target,args,icon,description,System.IO.Path.GetDirectoryName(target),7);
        }
        public void Save(string file,string target,string args,string icon,string description,string cwd,int show) {
            link.SetPath(target);
            link.SetWorkingDirectory(cwd);
            link.SetArguments(args);
            link.SetIconLocation(icon,0);
            link.SetDescription(description);
            link.SetShowCmd(show);
            ((IPersistFile)link).Save(file,true);
        }
    }
}
'@
    }
    return [DragonBot.ShellLink]::new()
}
function Get-DragonShortcut([string]$path) {
    if(![IO.File]::Exists($path)){return $null}
    if(([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)){throw 'Conflict'}
    $link=New-DragonShellLink
    try{$entry=$link.Read($path)}finally{$link.Dispose()}
    return [pscustomobject]@{target=$entry[0];args=$entry[1];path=$path}
}
