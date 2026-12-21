# Reads the Doubao desktop client's signed-in session from the running client.
# The client holds an exclusive lock on its Cookies SQLite file while running,
# so we scan the NetworkService process memory for the plaintext session cookie
# values that Chromium keeps in memory for outgoing requests.
# Output: a single-line JSON object on stdout. Never throws uncaught.
[CmdletBinding()]
param([switch]$Pretty)

$ErrorActionPreference = 'Stop'

$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;

public class DoubaoCookieScan {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct MEMORY_BASIC_INFORMATION {
    public IntPtr BaseAddress; public IntPtr AllocationBase; public uint AllocationProtect;
    public IntPtr RegionSize; public uint State; public uint Protect; public uint Type;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MEMORY_BASIC_INFORMATION mbi, IntPtr len);

  public static Dictionary<string, string> Scan(int pid, string[] patterns, string[] names) {
    var result = new Dictionary<string, string>();
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return result;
    var regs = new Regex[patterns.Length];
    for (int k = 0; k < patterns.Length; k++) regs[k] = new Regex(patterns[k], RegexOptions.Compiled);
    long addr = 0;
    MEMORY_BASIC_INFORMATION mbi;
    var enc = Encoding.GetEncoding(28591);
    while (true) {
      if (VirtualQueryEx(h, (IntPtr)addr, out mbi, (IntPtr)Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION))) == IntPtr.Zero) break;
      long baseA = mbi.BaseAddress.ToInt64(); long size = mbi.RegionSize.ToInt64();
      if (baseA == 0 && size == 0) break;
      addr = baseA + size;
      uint p = mbi.Protect & 0xff;
      bool readable = (p == 0x02 || p == 0x04 || p == 0x08 || p == 0x20 || p == 0x40 || p == 0x80) && ((mbi.Protect & 0x100) == 0);
      if (mbi.State != 0x1000 || !readable || size <= 0 || size >= 64L * 1024 * 1024) continue;
      byte[] buf = new byte[size];
      IntPtr read;
      if (!ReadProcessMemory(h, mbi.BaseAddress, buf, (int)size, out read)) continue;
      int n = (int)read.ToInt64();
      string s = enc.GetString(buf, 0, n);
      for (int k = 0; k < regs.Length; k++) {
        if (result.ContainsKey(names[k])) continue;
        var m = regs[k].Match(s);
        if (m.Success) {
          string val = m.Groups.Count > 1 ? m.Groups[1].Value : m.Value;
          if (val.Length >= 8 && val.Length <= 512) result[names[k]] = val;
        }
      }
      if (result.Count >= names.Length) break;
    }
    CloseHandle(h);
    return result;
  }
}
'@

try {
  if (-not ('DoubaoCookieScan' -as [type])) { Add-Type -TypeDefinition $cs -ErrorAction Stop }
  $procs = Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'NetworkService' }
  if (-not $procs) { $procs = Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" -ErrorAction SilentlyContinue }
  $patterns = @(
    '([0-9a-fA-F]{32})%7C\d{10}%7C\d+%7C',            # sid_guard (URL-encoded) -> sessionid
    '(?:^|[;\s])sessionid=([0-9a-zA-Z_\-\.%]{16,128})', # Cookie header sessionid=
    '(?:^|[;\s])msToken=([A-Za-z0-9_\-=%]{40,600})',    # Cookie header msToken=
    '([0-9a-fA-F]{32})\|\d{10}\|\d+\|'                   # sid_guard (plain)
  )
  $names = @('sessionid', 'sessionidHeader', 'msToken', 'sessionidPlain')
  $found = $null
  foreach ($p in $procs) {
    $r = [DoubaoCookieScan]::Scan([int]$p.ProcessId, $patterns, $names)
    if ($r -and $r.Count -gt 0) { $found = $r; if ($r.ContainsKey('sessionid')) { break } }
  }
  $out = @{ ok = $false }
  if ($found -ne $null) {
    $sid = $null
    foreach ($key in @('sessionid', 'sessionidHeader', 'sessionidPlain')) {
      if (-not $sid -and $found.ContainsKey($key)) { $sid = $found[$key] }
    }
    if ($sid) {
      $out.ok = $true
      $out.sessionid = $sid
      if ($found.ContainsKey('msToken')) { $out.msToken = $found['msToken'] }
    }
  }
  if ($Pretty) { $out | ConvertTo-Json -Depth 3 } else { $out | ConvertTo-Json -Depth 3 -Compress }
} catch {
  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}