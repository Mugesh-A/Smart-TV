const { spawn } = require('child_process');

const PS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WinInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [DllImport("user32.dll")]
  public static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void SendUnicodeString(string text) {
    foreach (char ch in text) {
      INPUT[] inputs = new INPUT[2];
      inputs[0].type = 1;
      inputs[0].U.ki.wScan = (ushort)ch;
      inputs[0].U.ki.dwFlags = 0x0004; // KEYEVENTF_UNICODE
      inputs[1].type = 1;
      inputs[1].U.ki.wScan = (ushort)ch;
      inputs[1].U.ki.dwFlags = 0x0004 | 0x0002; // KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
      SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
"@

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $parts = $line.Split(' ')
  $cmd = $parts[0]
  try {
    switch ($cmd) {
      "PING" {
        [Console]::Out.WriteLine("PONG")
        [Console]::Out.Flush()
      }
      "MOVE" {
        $dx = [int]$parts[1]
        $dy = [int]$parts[2]
        $pt = New-Object WinInput+POINT
        [WinInput]::GetCursorPos([ref]$pt) | Out-Null
        $w = [WinInput]::GetSystemMetrics(0)
        $h = [WinInput]::GetSystemMetrics(1)
        $nx = [Math]::Max(0, [Math]::Min($w - 1, $pt.X + $dx))
        $ny = [Math]::Max(0, [Math]::Min($h - 1, $pt.Y + $dy))
        [WinInput]::SetCursorPos($nx, $ny) | Out-Null
      }
      "CLICK" {
        [WinInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [WinInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      }
      "TAP" {
        $nx = [double]$parts[1]
        $ny = [double]$parts[2]
        $w = [WinInput]::GetSystemMetrics(0)
        $h = [WinInput]::GetSystemMetrics(1)
        $tx = [int]([Math]::Max(0, [Math]::Min($w - 1, $nx * $w)))
        $ty = [int]([Math]::Max(0, [Math]::Min($h - 1, $ny * $h)))
        [WinInput]::SetCursorPos($tx, $ty) | Out-Null
        [WinInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [WinInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      }
      "WHEEL" {
        $dy = [int]$parts[1]
        $dx = if ($parts.Length -gt 2) { [int]$parts[2] } else { 0 }
        if ($dy -ne 0) {
          [WinInput]::mouse_event(0x0800, 0, 0, $dy, [UIntPtr]::Zero)
        }
        if ($dx -ne 0) {
          [WinInput]::mouse_event(0x1000, 0, 0, $dx, [UIntPtr]::Zero)
        }
      }
      "KEY" {
        for ($i = 1; $i -lt $parts.Length; $i++) {
          $vk = [byte][int]$parts[$i]
          [WinInput]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
        }
        for ($i = $parts.Length - 1; $i -ge 1; $i--) {
          $vk = [byte][int]$parts[$i]
          [WinInput]::keybd_event($vk, 0, 2, [UIntPtr]::Zero)
        }
      }
      "TEXT" {
        $b64 = $parts[1]
        $txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
        [WinInput]::SendUnicodeString($txt)
      }
    }
  } catch {
    # Ignore transient input errors
  }
}
`;

class WinInputController {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.queue = [];
    this.readyResolvers = [];
  }

  ensureStarted() {
    if (process.platform !== 'win32') return null;
    if (this.proc && !this.proc.killed) return this.proc;

    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    this.ready = false;
    this.proc = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });

    this.proc.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      if (!this.ready && text.includes('READY')) {
        this.ready = true;
        while (this.queue.length > 0) {
          const line = this.queue.shift();
          this.proc.stdin.write(`${line}\n`);
        }
      }
      if (text.includes('PONG')) {
        while (this.readyResolvers.length > 0) {
          this.readyResolvers.shift()(true);
        }
      }
    });

    this.proc.on('exit', () => {
      this.proc = null;
      this.ready = false;
    });

    return this.proc;
  }

  send(line) {
    if (process.platform !== 'win32') return false;
    this.ensureStarted();
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    if (!this.ready) {
      this.queue.push(line);
      if (this.queue.length > 50) this.queue.shift();
      return true;
    }
    this.proc.stdin.write(`${line}\n`);
    return true;
  }

  ping(timeoutMs = 5000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.readyResolvers.push((ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.send('PING');
    });
  }

  moveBy(dx, dy) {
    return this.send(`MOVE ${Math.round(dx)} ${Math.round(dy)}`);
  }

  click() {
    return this.send('CLICK');
  }

  tapNormalized(normX, normY) {
    return this.send(`TAP ${Number(normX).toFixed(4)} ${Number(normY).toFixed(4)}`);
  }

  scroll(deltaX, deltaY) {
    // Windows WHEEL_DELTA is +120 for scroll UP, -120 for scroll DOWN.
    const wheelY = Math.round(-(deltaY || 0) * 1.8);
    const wheelX = Math.round((deltaX || 0) * 1.8);
    if (wheelY !== 0 || wheelX !== 0) {
      return this.send(`WHEEL ${wheelY} ${wheelX}`);
    }
    return false;
  }

  pressKeys(...vks) {
    return this.send(`KEY ${vks.join(' ')}`);
  }

  typeText(text) {
    if (!text) return false;
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    return this.send(`TEXT ${b64}`);
  }

  dispose() {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end();
        this.proc.kill();
      } catch (_) {}
      this.proc = null;
    }
  }
}

module.exports = { WinInputController };
