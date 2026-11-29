# Captura de ratón de bajo nivel mientras VS Code está al frente.
# Se usa porque el terminal integrado no reenvía eventos de ratón al
# Pseudoterminal. Cada línea se convierte en un reporte SGR 1006 en mouse.ts.
Add-Type -AssemblyName System.Windows.Forms
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class MouseHookNative {
  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct MSLLHOOKSTRUCT {
    public int X;
    public int Y;
    public uint MouseData;
    public uint Flags;
    public uint Time;
    public IntPtr ExtraInfo;
  }

  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr h, uint t);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", EntryPoint="GetModuleHandleW", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

  static IntPtr hook = IntPtr.Zero;
  static IntPtr target = IntPtr.Zero;

  public static void Start(IntPtr hwnd) {
    target = hwnd;
    hook = SetWindowsHookEx(14, Callback, GetModuleHandle("powershell.exe"), 0);
    Application.Run();
    if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
  }

  static IntPtr Callback(int n, IntPtr w, IntPtr l) {
    if (n >= 0 && target != IntPtr.Zero && GetForegroundWindow() == target) {
      var s = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(MSLLHOOKSTRUCT));
      int msg = w.ToInt32();
      if (msg == 0x0200) Console.WriteLine("MOVE " + s.X + " " + s.Y);
      else if (msg == 0x0201) Console.WriteLine("DOWN " + s.X + " " + s.Y);
      else if (msg == 0x0202) Console.WriteLine("UP " + s.X + " " + s.Y);
      else if (msg == 0x020A) Console.WriteLine("WHEEL " + s.X + " " + s.Y + " " + ((short)(s.MouseData >> 16)));
    }
    return CallNextHookEx(hook, n, w, l);
  }
}
'@
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition $source
$code = Get-Process Code | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $code) { exit 1 }
[MouseHookNative]::Start([IntPtr]$code.MainWindowHandle)
