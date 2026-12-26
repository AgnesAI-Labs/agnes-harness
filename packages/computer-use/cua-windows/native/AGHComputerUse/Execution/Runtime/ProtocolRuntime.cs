using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Agnes.ComputerUse.Protocol;

namespace Agnes.ComputerUse.Execution;

internal sealed class ActiveOperation
{
    private readonly object gate = new();
    private CancellationTokenSource? current;

    internal CancellationTokenSource Start()
    {
        var cts = new CancellationTokenSource();
        lock (gate) current = cts;
        return cts;
    }

    internal void Finish(CancellationTokenSource cts)
    {
        lock (gate)
        {
            if (ReferenceEquals(current, cts)) current = null;
        }
    }

    internal void Cancel()
    {
        CancellationTokenSource? cts;
        lock (gate) cts = current;
        if (cts is null) return;
        try { cts.Cancel(); }
        catch (ObjectDisposedException) { }
    }
}

internal static class ProtocolRuntime
{
    private static readonly HashSet<string> FailureAllowlist = new(StringComparer.Ordinal)
    {
        "DENIED", "BLOCKED", "CANCELLED", "STALE_TARGET", "CONTROL_LOST", "STALE_REVIEW", "USER_BUSY",
        "RESOURCE_BUSY", "DESKTOP_QUEUE_TIMEOUT", "UNSUPPORTED", "PERMISSION_REQUIRED", "UNKNOWN_OUTCOME",
        "PARTIAL", "READBACK_FAILED", "VERIFY_REQUIRED", "CLEANUP_FAILED", "NOT_RUNNING", "AMBIGUOUS",
        "WINDOW_NOT_EXPOSED", "UNVERIFIED", "LOGIN_REQUIRED", "SENSITIVE", "UNAVAILABLE", "INVALID_REQUEST",
        "TIMEOUT",
    };

    private static Mutex? heldExecution;

    internal static string HelperBuild { get; } = BuildIdentity();

    private static string BuildIdentity()
    {
        var version = typeof(Program).Assembly.GetName().Version ?? new Version(1, 2, 0);
        var text = $"{version.Major}.{version.Minor}.{version.Build}";
#if DEBUG
        const string channel = "debug";
#else
        const string channel = "release";
#endif
        return $"{text}+{channel}";
    }

    private static string ExecutablePath()
    {
        try
        {
            var location = typeof(Program).Assembly.Location;
            if (!string.IsNullOrEmpty(location))
            {
                var sibling = Path.ChangeExtension(location, ".exe");
                if (File.Exists(sibling)) return sibling;
            }
        }
        catch (Exception error) { _ = error; }
        return Environment.ProcessPath ?? "";
    }

    private static bool VerifyExecutable(string exeSha)
    {
        if (!WindowsWireMethods.IsHex64(exeSha)) return false;
        try
        {
            var path = ExecutablePath();
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return false;
            using var stream = File.OpenRead(path);
            return WindowsWireMethods.Hex(SHA256.HashData(stream)) == exeSha;
        }
        catch (Exception error)
        {
            _ = error;
            return false;
        }
    }

    internal static int CapabilityStatus(string exeSha)
    {
        try
        {
            if (!VerifyExecutable(exeSha)) return 78;
            var locked = DesktopSession.Locked() != false;
            var interactive = DesktopIdentity.IsDefaultInputDesktop();
            var accessibility = !locked && interactive;
            var screen = WindowCapture.IsSupported;
            var integrity = ProcessIntegrity.Read(Win32.GetCurrentProcess()) != null;
            var payload = new Dictionary<string, object?>
            {
                ["accessibility"] = accessibility,
                ["screen"] = screen,
                ["locked"] = locked,
                ["integrity"] = integrity,
                ["interactiveDesktop"] = interactive,
            };
            WriteStdout(JsonSerializer.SerializeToUtf8Bytes(payload, WireJson.Options));
            return 0;
        }
        catch (Exception error)
        {
            NativeLog.Report("NATIVE_CAPABILITY_STATUS", error);
            return 77;
        }
    }

    internal static int PrintControlEpoch()
    {
        try
        {
            var stamp = DesktopControlFile.EnsureStamp();
            WriteStdout(JsonSerializer.SerializeToUtf8Bytes(stamp, WireJson.Options));
            return 0;
        }
        catch (Exception error)
        {
            NativeLog.Report("NATIVE_CONTROL_EPOCH", error);
            return 77;
        }
    }

    internal static int PrintStopAll()
    {
        try
        {
            var receipt = DesktopControlFile.StopAll();
            WriteStdout(JsonSerializer.SerializeToUtf8Bytes(receipt, WireJson.Options));
            return 0;
        }
        catch (Exception error)
        {
            NativeLog.Report("NATIVE_STOP_ALL", error);
            return 77;
        }
    }

    private static void WriteStdout(byte[] bytes)
    {
        using var stream = Console.OpenStandardOutput();
        stream.Write(bytes);
        stream.Flush();
    }

    internal static string FailureCode(Exception error)
    {
        if (error is NativeFailure native) return MapCode(native.Code);
        if (error is WireRefusal refusal)
            return FailureAllowlist.Contains(refusal.Code) ? refusal.Code : "UNAVAILABLE";
        if (error is OperationCanceledException) return "CANCELLED";
        if (error is TimeoutException) return "TIMEOUT";
        return "UNAVAILABLE";
    }

    internal static string MapCode(string code)
    {
        if (FailureAllowlist.Contains(code)) return code;
        switch (code)
        {
            case "USER_ACTIVE":
            case "INPUT_GAP_TIMEOUT":
                return "USER_BUSY";
            case "PERMISSION_DENIED":
            case "FOREGROUND_DENIED":
            case "FOREGROUND_REQUIRED":
                return "DENIED";
            case "SESSION_LOCKED":
                return "LOGIN_REQUIRED";
            case "INPUT_BUSY":
            case "CLIPBOARD_BUSY":
                return "RESOURCE_BUSY";
            case "INPUT_BLOCKED":
                return "BLOCKED";
            case "INPUT_CLEANUP_FAILED":
                return "CLEANUP_FAILED";
            case "INPUT_NOT_HELD":
            case "INVALID_ARGUMENT":
            case "INVALID_CONFIG":
            case "INVALID_REQUEST":
            case "CLIPBOARD_LIMIT":
                return "INVALID_REQUEST";
            case "OBSERVATION_REQUIRED":
            case "WINDOW_CHANGED":
            case "WINDOW_NOT_FOUND":
            case "WRONG_WINDOW":
            case "WINDOW_UNAVAILABLE":
            case "DESKTOP_UNAVAILABLE":
            case "WRONG_SESSION":
            case "INVALID_ELEMENT":
            case "SELECTION_CHANGED":
                return "STALE_TARGET";
            case "WINDOW_OBSCURED":
            case "WINDOW_MINIMIZED":
                return "WINDOW_NOT_EXPOSED";
            case "APP_NOT_FOUND":
            case "LAUNCH_FAILED":
                return "NOT_RUNNING";
            case "TEXT_NOT_FOUND":
                return "AMBIGUOUS";
            case "CLIPBOARD_UNAVAILABLE":
            case "APP_DISCOVERY_FAILED":
            case "APP_IDENTITY_UNAVAILABLE":
            case "INPUT_UNAVAILABLE":
            case "NATIVE_RESPONSE_LIMIT":
                return "UNAVAILABLE";
            case "AX_TIMEOUT":
                return "TIMEOUT";
        }
        if (code.StartsWith("STALE_", StringComparison.Ordinal)) return "STALE_TARGET";
        if (code.StartsWith("UNSUPPORTED", StringComparison.Ordinal)) return "UNSUPPORTED";
        if (code.StartsWith("AMBIGUOUS", StringComparison.Ordinal)) return "AMBIGUOUS";
        return "UNAVAILABLE";
    }

    private static bool WaitCurrent(DesktopStamp stamp, int timeoutMs)
    {
        var deadline = Environment.TickCount64 + timeoutMs;
        while (true)
        {
            if (DesktopControlFile.Current(stamp)) return true;
            if (Environment.TickCount64 >= deadline) return false;
            Thread.Sleep(10);
        }
    }

    private static byte[] ReadPacket(Stream stream)
    {
        var header = new byte[4];
        var read = 0;
        while (read < header.Length)
        {
            var count = stream.Read(header, read, header.Length - read);
            if (count <= 0) throw new EndOfStreamException();
            read += count;
        }
        var length = BinaryPrimitives.ReadUInt32BigEndian(header);
        if (length == 0 || length > (uint)Methods.MaxFrame) throw new WireRefusal("DENIED");
        var body = new byte[length];
        var offset = 0;
        while (offset < body.Length)
        {
            var count = stream.Read(body, offset, body.Length - offset);
            if (count <= 0) throw new EndOfStreamException();
            offset += count;
        }
        return body;
    }

    private sealed class Bootstrap
    {
        internal required string Device { get; init; }
        internal required string Desktop { get; init; }
        internal required string HelperBuild { get; init; }
        internal required string ManifestDigest { get; init; }
        internal required string ContractSha256 { get; init; }
        internal required byte[] Secret { get; init; }
        internal required DesktopStamp DesktopControl { get; init; }
    }

    private static Bootstrap ParseBootstrap(byte[] bytes)
    {
        JsonElement value;
        try { value = Frames.Parse(bytes); }
        catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != 10)
            throw new WireRefusal("DENIED");
        var names = value.EnumerateObject().Select(field => field.Name).ToHashSet(StringComparer.Ordinal);
        foreach (var required in new[]
                 {
                     "platform", "protocol", "arch", "device", "desktop", "helperBuild", "manifestDigest",
                     "contractSha256", "secret", "desktopControl",
                 })
            if (!names.Contains(required)) throw new WireRefusal("DENIED");
        string Text(string name)
        {
            var item = value.GetProperty(name);
            if (!WindowsWireMethods.IsReference(item)) throw new WireRefusal("DENIED");
            return item.GetString()!;
        }
        if (!value.GetProperty("platform").ValueEquals("win32") ||
            value.GetProperty("protocol").ValueKind != JsonValueKind.Number ||
            value.GetProperty("protocol").GetDouble() != Methods.Version ||
            !value.GetProperty("arch").ValueEquals("x64"))
            throw new WireRefusal("DENIED");
        var device = Text("device");
        var desktop = Text("desktop");
        var helperBuild = Text("helperBuild");
        var manifestDigest = Text("manifestDigest");
        var contractSha256 = Text("contractSha256");
        if (!WindowsWireMethods.IsHex64(manifestDigest) || !WindowsWireMethods.IsHex64(contractSha256))
            throw new WireRefusal("DENIED");
        if (helperBuild != HelperBuild) throw new WireRefusal("VERSION");
        if (!WindowsWireMethods.CanonicalBase64(value.GetProperty("secret"), out var secret) ||
            secret.Length != 32 || !secret.Any(item => item != 0))
            throw new WireRefusal("DENIED");
        if (!DesktopControlFile.TryParseStamp(value.GetProperty("desktopControl"), out var desktopControl))
            throw new WireRefusal("DENIED");
        return new Bootstrap
        {
            Device = device,
            Desktop = desktop,
            HelperBuild = helperBuild,
            ManifestDigest = manifestDigest,
            ContractSha256 = contractSha256,
            Secret = secret,
            DesktopControl = desktopControl,
        };
    }

    internal static int Launch(string exeSha, string pipeName)
    {
        if (!VerifyExecutable(exeSha)) return 78;
        try
        {
            var execution = new Mutex(false, DesktopControlFile.ExecutionMutexName);
            bool owned;
            try { owned = execution.WaitOne(0); }
            catch (AbandonedMutexException) { owned = true; }
            if (!owned) return 77;
            heldExecution = execution;

            using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.None);
            try { pipe.Connect(5000); }
            catch (TimeoutException) { return 75; }
            catch (IOException) { return 77; }
            byte[] bootstrapBytes;
            try { bootstrapBytes = ReadPacket(pipe); }
            catch (Exception error) when (error is IOException or EndOfStreamException or WireRefusal or InvalidDataException)
            {
                _ = error;
                return 77;
            }
            Bootstrap bootstrap;
            try { bootstrap = ParseBootstrap(bootstrapBytes); }
            catch (WireRefusal refusal)
            {
                return refusal.Code == "VERSION" ? 78 : 77;
            }
            if (!WaitCurrent(bootstrap.DesktopControl, 100)) return 77;
            using var stdin = Console.OpenStandardInput();
            using var stdout = Console.OpenStandardOutput();
            var runtime = new WindowsExecutionRuntime(bootstrap, pipe, stdin, stdout);
            return runtime.Run();
        }
        catch (Exception error)
        {
            NativeLog.Report("NATIVE_LAUNCH", error);
            return 77;
        }
    }

    private static void ValidateExecutionRequest(JsonElement frame)
    {
        bool accepted;
        try
        {
            accepted = Envelopes.ExecutionRequest(frame, WindowsWireMethods.SystemInput, directedScroll: true);
        }
        catch (InvalidDataException)
        {
            throw new WireRefusal("DENIED");
        }
        if (!accepted) throw new WireRefusal("DENIED");
    }

    private static void ValidateFeedback(ParsedRequest request)
    {
        if (request.LeaseId is null || request.Payload.ValueKind != JsonValueKind.Object)
            throw new WireRefusal("DENIED");
        var payload = request.Payload;
        var expected = request.Method is "turn.begin" or "feedback.preference" ? 2 : 1;
        if (payload.EnumerateObject().Count() != expected ||
            !payload.TryGetProperty("turn", out var turn) || turn.ValueKind != JsonValueKind.String ||
            turn.GetString() is not { Length: > 0 and <= 1024 } text ||
            text.Any(char.IsWhiteSpace) || text.Contains('/') || text.Contains('\\'))
            throw new WireRefusal("DENIED");
        if (expected == 2 &&
            (!payload.TryGetProperty("animation", out var animation) ||
             animation.ValueKind is not (JsonValueKind.True or JsonValueKind.False)))
            throw new WireRefusal("DENIED");
    }

    private sealed class HandshakeResult(string ready, AuthenticatedLane work, AuthenticatedLane control,
        string connection, string requestId, long seq)
    {
        internal string Ready { get; } = ready;
        internal AuthenticatedLane Work { get; } = work;
        internal AuthenticatedLane Control { get; } = control;
        internal string Connection { get; } = connection;
        internal string RequestId { get; } = requestId;
        internal long Seq { get; } = seq;
    }

    private sealed class WorkEventWriter(AuthenticatedLane lane, Stream output)
    {
        private readonly object gate = new();
        private long streamSeq;

        private void Write(byte[] record)
        {
            var packet = lane.Seal(record);
            output.Write(packet);
            output.Flush();
        }

        internal void Send(byte[] record)
        {
            lock (gate) Write(record);
        }

        internal void SendEvent(object payload)
        {
            lock (gate)
            {
                streamSeq++;
                var frame = new { kind = "event", streamSeq, epoch = 0, topic = "visual", payload };
                Write(JsonSerializer.SerializeToUtf8Bytes(frame, WireJson.Options));
            }
        }
    }

    private sealed class WindowsExecutionRuntime
    {
        private readonly Bootstrap bootstrap;
        private readonly NamedPipeClientStream pipe;
        private readonly Stream stdin;
        private readonly Stream stdout;
        private readonly NativeConfig config;
        private readonly ClientState state = new();
        private readonly MtaDispatcher mta;
        private readonly StaDispatcher sta;
        private readonly StaDispatcher inputThread;
        private readonly DesktopExecutor executor;
        private readonly ActiveOperation active = new();
        private readonly SessionFence fence;
        private readonly byte[] streamKey;
        private AuthenticatedLane? workLane;
        private AuthenticatedLane? controlLane;
        private string connection = "";
        private int stopping;

        internal WindowsExecutionRuntime(Bootstrap bootstrap, NamedPipeClientStream pipe, Stream stdin, Stream stdout)
        {
            this.bootstrap = bootstrap;
            this.pipe = pipe;
            this.stdin = stdin;
            this.stdout = stdout;
            streamKey = (byte[])bootstrap.Secret.Clone();
            config = new NativeConfig(
                MaxRequestBytes: 1_048_576,
                MaxResponseBytes: 4 * 1024 * 1024,
                AxTimeoutMs: 5000,
                TextEventIntervalMs: 5,
                ScreenshotTimeoutMs: 5000,
                TimeoutMs: 10_000,
                GraceMs: 500,
                PollIntervalMs: 40,
                MaxClickHoldMs: 10_000,
                MaxDiffNotifications: 50,
                InputGap: new InputGapConfig(Show: null,
                    Activate: new InputGapPolicy(150, 700, InputEvents.All),
                    UseSystemInput: new InputGapPolicy(150, 700, InputEvents.Keyboard)),
                RecentActivityWindowMs: 30_000,
                ActivityReadKey: null);
            mta = new MtaDispatcher();
            sta = new StaDispatcher("agh-cua-desktop");
            inputThread = new StaDispatcher("agh-cua-input");
            var windowActivity = new WindowActivity(DesktopActivity.GetTickCount64);
            var desktopActivity = inputThread
                .Invoke(_ => new DesktopActivity(windowActivity), CancellationToken.None)
                .GetAwaiter().GetResult();
            executor = new DesktopExecutor(mta, sta, desktopActivity, inputThread, windowActivity);
            executor.Connect(state, config);
            fence = new SessionFence(bootstrap.DesktopControl, _ => active.Cancel(),
                () => executor.ReleaseInputs(state, config.GraceMs));
        }

        internal int Run()
        {
            var handshake = Handshake();
            workLane = handshake.Work;
            controlLane = handshake.Control;
            connection = handshake.Connection;

            WriteHelloResponse(handshake.RequestId, handshake.Seq, new Dictionary<string, object?> { ["proof"] = handshake.Ready });
            var workEventWriter = new WorkEventWriter(workLane, stdout);
            state.Visual = new VisualFeedback(workEventWriter.SendEvent);
            var controlThread = new Thread(ControlLoop)
            {
                IsBackground = true,
                Name = "agh-cua-control",
            };
            controlThread.Start();
            StartWatchers();

            var session = new WorkSession(connection, streamKey, fence, executor, state, config,
                bootstrap.Device, bootstrap.Desktop, active);
            long seq = 0;
            while (true)
            {
                byte[]? envelope;
                try { envelope = Frames.Read(stdin, PacketKind.Sealed); }
                catch (InvalidDataException) { Cleanup(77); return 77; }
                catch (IOException) { Cleanup(0); return 0; }
                if (envelope is null) { Cleanup(0); return 0; }
                seq++;
                byte[] record;
                try { record = workLane.Open(envelope); }
                catch (WireRefusal) { Cleanup(77); return 77; }
                ParsedRequest request;
                try { request = WireRequest.Parse(record, seq); }
                catch (WireRefusal) { Cleanup(77); return 77; }
                if (request.Connection != connection || request.Method is not ("open" or "operate"))
                {
                    Cleanup(77);
                    return 77;
                }
                var response = new Dictionary<string, object?>
                {
                    ["kind"] = "response",
                    ["requestId"] = request.RequestId,
                    ["seq"] = request.Seq,
                    ["ok"] = true,
                };
                try
                {
                    var payload = request.Method == "open" ? session.Open(request) : session.Operate(request);
                    response["payload"] = payload;
                }
                catch (Exception error)
                {
                    response.Remove("payload");
                    response["ok"] = false;
                    response["phase"] = request.Method;
                    response["retryableRead"] = false;
                    response["code"] = FailureCode(error);
                }
                response["seq"] = seq;
                byte[] bytes;
                try { bytes = JsonSerializer.SerializeToUtf8Bytes(response, WireJson.Options); }
                catch (Exception error)
                {
                    _ = error;
                    Cleanup(77);
                    return 77;
                }
                try { workEventWriter.Send(bytes); }
                catch (Exception error) when (error is IOException)
                {
                    _ = error;
                    Cleanup(0);
                    return 0;
                }
                catch (Exception error) when (error is WireRefusal or CryptographicException)
                {
                    _ = error;
                    Cleanup(77);
                    return 77;
                }
            }
        }

        private HandshakeResult Handshake()
        {
            byte[] first;
            try { first = Frames.Read(stdin, PacketKind.HelloRequest) ?? throw new WireRefusal("DENIED"); }
            catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
            JsonElement firstFrame;
            try { firstFrame = Frames.Parse(first); }
            catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
            var header1 = firstFrame.GetProperty("header");
            var payload1 = firstFrame.GetProperty("payload");
            var firstConnection = header1.GetProperty("connection").GetString()!;
            var firstRequest = header1.GetProperty("requestId").GetString()!;
            if (firstConnection.Length != 64 ||
                !header1.GetProperty("method").ValueEquals("hello") ||
                !payload1.GetProperty("role").ValueEquals("execution") ||
                payload1.GetProperty("min").GetDouble() != Methods.Version ||
                payload1.GetProperty("max").GetDouble() != Methods.Version ||
                !payload1.GetProperty("helperBuild").ValueEquals(bootstrap.HelperBuild) ||
                !payload1.GetProperty("manifestDigest").ValueEquals(bootstrap.ManifestDigest) ||
                !payload1.GetProperty("contractSha256").ValueEquals(bootstrap.ContractSha256))
                throw new WireRefusal("DENIED");
            var challenge = WindowsWireMethods.Hex(RandomNumberGenerator.GetBytes(32));
            var pairing = new Pairing(bootstrap.Secret, first, challenge, "x64", bootstrap.Device, bootstrap.Desktop);
            WriteHelloResponse(firstRequest, 1, new Dictionary<string, object?>
            {
                ["challenge"] = challenge,
                ["proof"] = pairing.HelperProof,
            });
            byte[] second;
            try { second = Frames.Read(stdin, PacketKind.HelloRequest) ?? throw new WireRefusal("DENIED"); }
            catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
            JsonElement secondFrame;
            try { secondFrame = Frames.Parse(second); }
            catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
            var header2 = secondFrame.GetProperty("header");
            var payload2 = secondFrame.GetProperty("payload");
            var secondRequest = header2.GetProperty("requestId").GetString()!;
            if (header2.GetProperty("connection").GetString() != firstConnection ||
                !header2.GetProperty("method").ValueEquals("hello"))
                throw new WireRefusal("DENIED");
            var proof = payload2.GetProperty("proof").GetString();
            if (!WindowsWireMethods.IsHex64(proof)) throw new WireRefusal("DENIED");
            var (ready, work, control) = pairing.Finish(Convert.FromHexString(proof!));
            return new HandshakeResult(ready, work, control, firstConnection, secondRequest, 2);
        }

        private void WriteHelloResponse(string requestId, long seq, Dictionary<string, object?> payload)
        {
            var response = new Dictionary<string, object?>
            {
                ["kind"] = "response",
                ["requestId"] = requestId,
                ["seq"] = seq,
                ["ok"] = true,
                ["payload"] = payload,
            };
            var bytes = JsonSerializer.SerializeToUtf8Bytes(response, WireJson.Options);
            Frames.Write(stdout, PacketKind.HelloResponse, bytes);
            stdout.Flush();
        }

        private void StartWatchers()
        {
            new Thread(() =>
            {
                while (Volatile.Read(ref stopping) == 0)
                {
                    if (!DesktopControlFile.Current(bootstrap.DesktopControl))
                    {
                        Cleanup(77);
                        return;
                    }
                    Thread.Sleep(20);
                }
            }) { IsBackground = true, Name = "agh-cua-control-watch" }.Start();
            new Thread(() =>
            {
                while (Volatile.Read(ref stopping) == 0)
                {
                    if (fence.Expired)
                    {
                        Cleanup(0);
                        return;
                    }
                    Thread.Sleep(250);
                }
            }) { IsBackground = true, Name = "agh-cua-watchdog" }.Start();
        }

        private void ControlLoop()
        {
            try
            {
                long seq = 0;
                while (true)
                {
                    var envelope = Frames.Read(pipe, PacketKind.Sealed);
                    if (envelope is null)
                    {
                        Cleanup(0);
                        return;
                    }
                    seq++;
                    var record = controlLane!.Open(envelope);
                    var request = WireRequest.Parse(record, seq);
                    if (request.Connection != connection) throw new WireRefusal("DENIED");
                    var response = new Dictionary<string, object?>
                    {
                        ["kind"] = "response",
                        ["requestId"] = request.RequestId,
                        ["seq"] = request.Seq,
                        ["ok"] = true,
                    };
                    switch (request.Method)
                    {
                        case "ping":
                            ValidateExecutionRequest(request.Frame);
                            fence.Heartbeat();
                            response["payload"] = new Dictionary<string, object?>();
                            break;
                        case "cancel":
                        case "revoke":
                        {
                            ValidateExecutionRequest(request.Frame);
                            var leaseId = request.LeaseId!;
                            var epoch = request.Payload.GetProperty("epoch").GetInt64();
                            response.Remove("ok");
                            response["kind"] = "cancelAck";
                            response["result"] = fence.Stop(leaseId, epoch);
                            active.Cancel();
                            break;
                        }
                        case "close":
                        {
                            ValidateExecutionRequest(request.Frame);
                            var leaseId = request.LeaseId!;
                            var receipt = fence.Stop(leaseId, null);
                            active.Cancel();
                            response["payload"] = receipt;
                            break;
                        }
                        case "turn.begin":
                        case "turn.end":
                        case "feedback.preference":
                        case "feedback.keepAlive":
                        {
                            ValidateFeedback(request);
                            fence.Check(request.LeaseId!);
                            state.Visual!.Handle(request.Method, request.Payload);
                            response["payload"] = new Dictionary<string, object?>();
                            break;
                        }
                        default:
                            throw new WireRefusal("DENIED");
                    }
                    var bytes = JsonSerializer.SerializeToUtf8Bytes(response, WireJson.Options);
                    var packet = controlLane.Seal(bytes);
                    pipe.Write(packet);
                    pipe.Flush();
                }
            }
            catch (Exception error)
            {
                _ = error;
                Cleanup(0);
            }
        }

        internal void Cleanup(int code)
        {
            if (Interlocked.Exchange(ref stopping, 1) != 0)
            {
                Thread.Sleep(Timeout.Infinite);
                return;
            }
            try
            {
                try { fence.Invalidate(); }
                catch (Exception error) { _ = error; }
                active.Cancel();
                try { executor.ReleaseConnection(state, config.GraceMs).GetAwaiter().GetResult(); }
                catch (Exception error) { _ = error; }
                try { workLane?.Close(); }
                catch (Exception error) { _ = error; }
                try { controlLane?.Close(); }
                catch (Exception error) { _ = error; }
                CryptographicOperations.ZeroMemory(streamKey);
                try { stdout.Flush(); }
                catch (Exception error) { _ = error; }
            }
            finally
            {
                Environment.Exit(code);
            }
        }
    }

    private sealed class WorkSession(string connection, byte[] key, SessionFence fence, DesktopExecutor executor,
        ClientState state, NativeConfig config, string device, string desktop, ActiveOperation active)
    {
        private string[]? owner;
        private string? lease;
        private long? grant;
        private bool step;
        private readonly OperationLedger operations = new();

        internal Dictionary<string, object?> Open(ParsedRequest request)
        {
            ValidateExecutionRequest(request.Frame);
            var payload = request.Payload;
            if (!payload.GetProperty("device").ValueEquals(device) ||
                !payload.GetProperty("desktop").ValueEquals(desktop))
                throw new WireRefusal("DENIED");
            var principal = new[]
            {
                "actor", "profile", "generation", "rootId", "session", "lane", "definitionFingerprint",
                "permissionMode",
            }.Select(name => payload.GetProperty(name).GetString()!).ToArray();
            var mode = payload.GetProperty("permissionMode").GetString()!;
            if (owner != null && !owner.SequenceEqual(principal, StringComparer.Ordinal))
                throw new WireRefusal("RESOURCE_BUSY");
            var id = Guid.NewGuid().ToString("D");
            var epoch = payload.GetProperty("cancelEpoch").GetInt64();
            fence.Open(id, epoch);
            var opened = false;
            try
            {
                owner = principal;
                step = mode == "step";
                grant = null;
                lease = id;
                opened = true;
                return new Dictionary<string, object?>
                {
                    ["id"] = id,
                    ["epoch"] = epoch,
                    ["connection"] = connection,
                    ["ttlMs"] = 15000,
                };
            }
            finally
            {
                if (!opened)
                {
                    try { fence.Stop(id, null); }
                    catch (Exception error) { _ = error; }
                }
            }
        }

        internal Dictionary<string, object?> Operate(ParsedRequest request)
        {
            var leaseId = request.LeaseId!;
            if (lease != leaseId) throw new WireRefusal("CONTROL_LOST");
            ValidateExecutionRequest(request.Frame);
            var call = MethodCall.Parse(request.Payload, connection, leaseId, key);
            if (call.Sample) throw new WireRefusal("DENIED");
            _ = step;
            fence.Check(leaseId, call.Epoch);
            operations.Consume(call.Operation);
            if (grant.HasValue && grant.Value != call.Grant) throw new WireRefusal("DENIED");
            grant = call.Grant;
            fence.BeginAction(call.Operation);
            using var cts = active.Start();
            NativeFailure? reportedFailure = null;
            object value;
            try
            {
                try
                {
                    var native = new NativeRequest(request.RequestId, call.Method, call.Params, false, call.ToolUseId);
                    value = executor.Execute(native, state, config, cts.Token, error => reportedFailure = error)
                        .GetAwaiter().GetResult();
                }
                catch (OperationCanceledException) when (reportedFailure is not null)
                {
                    throw reportedFailure;
                }
            }
            finally
            {
                fence.EndAction();
                active.Finish(cts);
            }
            JsonElement result;
            try
            {
                result = JsonSerializer.SerializeToElement(value, WireJson.Options);
            }
            catch (Exception error)
            {
                _ = error;
                throw new WireRefusal("UNAVAILABLE");
            }
            try { fence.Check(leaseId, call.Epoch); }
            catch (NativeFailure)
            {
                if (result.ValueKind == JsonValueKind.Object &&
                    result.TryGetProperty("dispatched", out var dispatched) &&
                    dispatched.ValueKind == JsonValueKind.True)
                    throw new WireRefusal("UNKNOWN_OUTCOME");
                throw;
            }
            JsonElement operation;
            try { operation = Frames.Parse(Encoding.UTF8.GetBytes(call.Request)); }
            catch (InvalidDataException) { throw new WireRefusal("DENIED"); }
            if (!Methods.AcceptsResult(operation, result, WindowsWireMethods.SystemInput, directedScroll: true))
                throw new WireRefusal("UNAVAILABLE");
            MethodReply.Validate(call.Method, call.Params, result, semanticHover: false);
            var responsePayload = new Dictionary<string, object?> { ["result"] = result };
            var size = Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(responsePayload, WireJson.Options));
            if (size >= 190 * 1024) throw new WireRefusal("UNAVAILABLE");
            return responsePayload;
        }
    }
}
