// A console for ./joy in cli/tests.roc on Windows, which builds this with the
// C# compiler that comes with Windows. The tests send Ctrl-C with kill and get
// a terminal from script on Unix. Windows has neither.
//
// Each way runs the program without the backup and restore privileges that an
// administrator's SSH session or CI runner can hold, with which Windows opens
// a folder whatever its permissions say, as nobody's own shell does.
//
//   console run <program> [<arg>...]
//       Runs the program with this program's stdin, stdout and stderr. Exits
//       with the program's exit code.
//
//   console group <program> [<arg>...]
//       Runs the program in a process group of its own, on this console and
//       with this program's stdout and stderr. Each line on stdin sends the
//       group Ctrl-C. Exits with the program's exit code.
//
//   console terminal <columns> <rows> <program> [<arg>...]
//       Runs the program on a console of its own, of that size. Each character
//       on stdin is typed there as a key, and the console's text is printed
//       after a line "----- screen" whenever it changes. Exits with the
//       program's exit code.

using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class Console_
{
    const uint CREATE_NEW_PROCESS_GROUP = 0x200;
    const int STARTF_USESTDHANDLES = 0x100;
    const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
    const uint HANDLE_FLAG_INHERIT = 1;
    const uint INFINITE = 0xFFFFFFFF;
    const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
    const uint FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, OPEN_EXISTING = 3;
    const uint CTRL_C_EVENT = 0;
    const short KEY_EVENT = 1;
    const int SHIFT_PRESSED = 0x10;
    const uint TOKEN_ADJUST_PRIVILEGES = 0x20, TOKEN_QUERY = 0x8;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct SMALL_RECT { public short Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct CONSOLE_SCREEN_BUFFER_INFO
    {
        public COORD dwSize, dwCursorPosition;
        public short wAttributes;
        public SMALL_RECT srWindow;
        public COORD dwMaximumWindowSize;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct TOKEN_PRIVILEGES { public int PrivilegeCount; public long Luid; public int Attributes; }

    [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
    struct INPUT_RECORD
    {
        [FieldOffset(0)] public short EventType;
        [FieldOffset(4)] public int bKeyDown;
        [FieldOffset(8)] public short wRepeatCount;
        [FieldOffset(10)] public short wVirtualKeyCode;
        [FieldOffset(12)] public short wVirtualScanCode;
        [FieldOffset(14)] public char UnicodeChar;
        [FieldOffset(16)] public int dwControlKeyState;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder line, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint group);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AllocConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] list, uint count);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr screen, out CONSOLE_SCREEN_BUFFER_INFO info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool ReadConsoleOutputCharacterW(IntPtr screen, [Out] char[] text, uint length, COORD at, out uint read);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WriteConsoleInputW(IntPtr input, INPUT_RECORD[] records, uint count, out uint written);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleScreenBufferSize(IntPtr screen, COORD size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleWindowInfo(IntPtr screen, bool absolute, ref SMALL_RECT window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char key);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES state, int length, IntPtr previous, IntPtr returnLength);

    static int Main(string[] args)
    {
        try
        {
            Drop("SeBackupPrivilege");
            Drop("SeRestorePrivilege");
            if (args.Length >= 2 && args[0] == "run")
                return Run(Rest(args, 1));
            if (args.Length >= 2 && args[0] == "group")
                return Group(Rest(args, 1));
            if (args.Length >= 4 && args[0] == "terminal")
                return Terminal(short.Parse(args[1]), short.Parse(args[2]), Rest(args, 3));
            Console.Error.WriteLine("usage: console run <program> [<arg>...]\n       console group <program> [<arg>...]\n       console terminal <columns> <rows> <program> [<arg>...]");
            return 2;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("console: " + e.Message);
            return 2;
        }
    }

    static int Run(string[] command)
    {
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        foreach (IntPtr handle in new[] { startup.hStdInput, startup.hStdOutput, startup.hStdError })
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        PROCESS_INFORMATION process;
        Check(CreateProcessW(null, CommandLine(command), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out process), "could not start " + command[0]);
        WaitForSingleObject(process.hProcess, INFINITE);
        uint code;
        GetExitCodeProcess(process.hProcess, out code);
        return (int)code;
    }

    static int Group(string[] command)
    {
        IntPtr input = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        IntPtr output = GetStdHandle(STD_OUTPUT_HANDLE);
        IntPtr error = GetStdHandle(STD_ERROR_HANDLE);
        foreach (IntPtr handle in new[] { input, output, error })
            Check(SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "could not pass on a standard handle");
        Stream lines = Console.OpenStandardInput();
        // Ctrl-C goes to the processes on a console, so there must be one.
        if (GetConsoleProcessList(new uint[1], 1) == 0)
        {
            Check(AllocConsole(), "could not make a console");
            ShowWindow(GetConsoleWindow(), 0);
        }
        // Only the group gets Ctrl-C, but should the whole console get it,
        // this program lives on to say what happened.
        SetConsoleCtrlHandler(IntPtr.Zero, true);
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = input;
        startup.hStdOutput = output;
        startup.hStdError = error;
        PROCESS_INFORMATION process;
        Check(CreateProcessW(null, CommandLine(command), IntPtr.Zero, IntPtr.Zero, true, CREATE_NEW_PROCESS_GROUP, IntPtr.Zero, null, ref startup, out process), "could not start " + command[0]);
        uint group = (uint)process.dwProcessId;
        Thread interrupter = new Thread(() =>
        {
            int read;
            while ((read = lines.ReadByte()) >= 0)
                if (read == '\n')
                    GenerateConsoleCtrlEvent(CTRL_C_EVENT, group);
        });
        interrupter.IsBackground = true;
        interrupter.Start();
        WaitForSingleObject(process.hProcess, INFINITE);
        uint code;
        GetExitCodeProcess(process.hProcess, out code);
        return (int)code;
    }

    static int Terminal(short columns, short rows, string[] command)
    {
        IntPtr keysHandle = GetStdHandle(STD_INPUT_HANDLE);
        IntPtr outHandle = GetStdHandle(STD_OUTPUT_HANDLE);
        SetHandleInformation(keysHandle, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(outHandle, HANDLE_FLAG_INHERIT, 0);
        Stream keys = new FileStream(new SafeFileHandle(keysHandle, false), FileAccess.Read, 1);
        Stream output = new FileStream(new SafeFileHandle(outHandle, false), FileAccess.Write, 1);
        // A console of its own, which the program shares with this one, so
        // this one can type there and read the screen.
        FreeConsole();
        Check(AllocConsole(), "could not make a console");
        ShowWindow(GetConsoleWindow(), 0);
        IntPtr input = Open("CONIN$");
        IntPtr screen = Open("CONOUT$");
        SMALL_RECT smallest = new SMALL_RECT { Left = 0, Top = 0, Right = 0, Bottom = 0 };
        SetConsoleWindowInfo(screen, true, ref smallest);
        Check(SetConsoleScreenBufferSize(screen, new COORD { X = columns, Y = 3000 }), "could not size the screen");
        SMALL_RECT window = new SMALL_RECT { Left = 0, Top = 0, Right = (short)(columns - 1), Bottom = (short)(rows - 1) };
        Check(SetConsoleWindowInfo(screen, true, ref window), "could not size the window");
        foreach (IntPtr handle in new[] { input, screen })
            Check(SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "could not pass on the console");
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = input;
        startup.hStdOutput = screen;
        startup.hStdError = screen;
        PROCESS_INFORMATION process;
        Check(CreateProcessW(null, CommandLine(command), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out process), "could not start " + command[0]);
        Thread typist = new Thread(() =>
        {
            int read;
            while ((read = keys.ReadByte()) >= 0)
                Type(input, (char)read);
        });
        typist.IsBackground = true;
        typist.Start();
        string shown = null;
        while (true)
        {
            bool exited = WaitForSingleObject(process.hProcess, 50) == 0;
            string now = Screen();
            if (now != shown)
            {
                byte[] bytes = Encoding.UTF8.GetBytes("----- screen\n" + now);
                output.Write(bytes, 0, bytes.Length);
                output.Flush();
                shown = now;
            }
            if (exited)
                break;
        }
        uint code;
        GetExitCodeProcess(process.hProcess, out code);
        return (int)code;
    }

    // The text of the screen the console shows now, up to the cursor's line.
    static string Screen()
    {
        IntPtr screen = Open("CONOUT$");
        try
        {
            CONSOLE_SCREEN_BUFFER_INFO info;
            Check(GetConsoleScreenBufferInfo(screen, out info), "could not read the screen");
            char[] row = new char[info.dwSize.X];
            StringBuilder text = new StringBuilder();
            for (short y = 0; y <= info.dwCursorPosition.Y; y++)
            {
                uint read;
                Check(ReadConsoleOutputCharacterW(screen, row, (uint)row.Length, new COORD { X = 0, Y = y }, out read), "could not read the screen");
                text.Append(new string(row, 0, (int)read).TrimEnd()).Append('\n');
            }
            return text.ToString();
        }
        finally
        {
            CloseHandle(screen);
        }
    }

    // Press and release the key for `key`.
    static void Type(IntPtr input, char key)
    {
        short virtualKey;
        int state = 0;
        if (key == '\u001b')
            virtualKey = 0x1B;
        else if (key == '\r' || key == '\n')
        {
            virtualKey = 0x0D;
            key = '\r';
        }
        else
        {
            short scan = VkKeyScanW(key);
            virtualKey = (short)(scan & 0xFF);
            if ((scan & 0x100) != 0)
                state = SHIFT_PRESSED;
        }
        INPUT_RECORD[] records = new INPUT_RECORD[2];
        for (int i = 0; i < 2; i++)
        {
            records[i].EventType = KEY_EVENT;
            records[i].bKeyDown = i == 0 ? 1 : 0;
            records[i].wRepeatCount = 1;
            records[i].wVirtualKeyCode = virtualKey;
            records[i].UnicodeChar = key;
            records[i].dwControlKeyState = state;
        }
        uint written;
        Check(WriteConsoleInputW(input, records, 2, out written), "could not type");
    }

    // Turn a privilege off for this program and the ones it starts, if it
    // holds it at all.
    static void Drop(string privilege)
    {
        IntPtr token;
        Check(OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out token), "could not open this program's token");
        TOKEN_PRIVILEGES off = new TOKEN_PRIVILEGES { PrivilegeCount = 1, Attributes = 0 };
        Check(LookupPrivilegeValueW(null, privilege, out off.Luid), "could not look up " + privilege);
        Check(AdjustTokenPrivileges(token, false, ref off, 0, IntPtr.Zero, IntPtr.Zero), "could not drop " + privilege);
        CloseHandle(token);
    }

    static IntPtr Open(string name)
    {
        IntPtr handle = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        Check(handle != new IntPtr(-1), "could not open " + name);
        return handle;
    }

    static void Check(bool ok, string what)
    {
        if (!ok)
            throw new Exception(what + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
    }

    static string[] Rest(string[] args, int from)
    {
        string[] rest = new string[args.Length - from];
        Array.Copy(args, from, rest, 0, rest.Length);
        return rest;
    }

    // The words quoted the way programs on Windows split their command line.
    static StringBuilder CommandLine(string[] words)
    {
        StringBuilder line = new StringBuilder();
        foreach (string word in words)
        {
            if (line.Length > 0)
                line.Append(' ');
            if (word.Length > 0 && word.IndexOfAny(new[] { ' ', '\t', '"' }) < 0)
            {
                line.Append(word);
                continue;
            }
            line.Append('"');
            int slashes = 0;
            foreach (char c in word)
            {
                if (c == '\\')
                {
                    slashes++;
                    continue;
                }
                line.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
                line.Append(c);
                slashes = 0;
            }
            line.Append('\\', slashes * 2);
            line.Append('"');
        }
        return line;
    }
}
