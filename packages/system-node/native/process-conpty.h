// Included by process-restricted.h. One trusted broker and one pseudoconsole per Job.
// Resolve the APIs lazily so ordinary pipe launches still load on older Windows builds.
template<typename Function>
static Function consoleApi(const char* name) {
  const FARPROC address = GetProcAddress(GetModuleHandleW(L"kernel32.dll"), name);
  Function result;
  static_assert(sizeof(result) == sizeof(address));
  std::memcpy(&result, &address, sizeof(result));
  return result;
}

struct ProcessPty {
  decltype(&CreatePseudoConsole) create = consoleApi<decltype(&CreatePseudoConsole)>("CreatePseudoConsole");
  decltype(&ResizePseudoConsole) resize = consoleApi<decltype(&ResizePseudoConsole)>("ResizePseudoConsole");
  decltype(&ClosePseudoConsole) close = consoleApi<decltype(&ClosePseudoConsole)>("ClosePseudoConsole");
  HPCON console = nullptr;
  Handle input{nullptr}, output{nullptr};
  ~ProcessPty() { if (console) close(console); }
};

static bool ptySize(napi_env env, const napi_value* args, COORD& size) {
  double columns, rows;
  if (napi_get_value_double(env, args[0], &columns) != napi_ok ||
      napi_get_value_double(env, args[1], &rows) != napi_ok ||
      !(columns >= 1 && columns <= 1000 && columns == std::floor(columns) &&
        rows >= 1 && rows <= 1000 && rows == std::floor(rows))) {
    napi_throw_range_error(env, "EINVAL", "Invalid terminal dimensions"); return false;
  }
  size = {static_cast<SHORT>(columns), static_cast<SHORT>(rows)};
  return true;
}

static bool createPty(napi_env env, ProcessPty& pty, const napi_value* args, LPPROC_THREAD_ATTRIBUTE_LIST list) {
  COORD size;
  if (!ptySize(env, args, size)) return false;
  if (!pty.create || !pty.resize || !pty.close) {
    napi_throw_error(env, "E_CONPTY_UNAVAILABLE", "Windows pseudoconsole APIs unavailable"); return false;
  }
  // The console endpoints must be synchronous. Node's stdio pipes are overlapped.
  Handle reader(nullptr), writer(nullptr);
  if (!CreatePipe(&reader.value, &pty.input.value, nullptr, 0) ||
      !CreatePipe(&pty.output.value, &writer.value, nullptr, 0)) {
    failure(env, "CreatePipe ConPTY", GetLastError()); return false;
  }
  const HRESULT result = pty.create(size, reader.value, writer.value, 0, &pty.console);
  if (FAILED(result)) {
    failure(env, "CreatePseudoConsole", HRESULT_CODE(result)); return false;
  }
  if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pty.console,
                                 sizeof(pty.console), nullptr, nullptr)) {
    failure(env, "UpdateProcThreadAttribute ConPTY", GetLastError()); return false;
  }
  return true;
}

// The broker has its own libuv pool, with at most one read, one write and one control
// operation outstanding. Older Windows versions need a reader active throughout close.
enum class PtyOperation { Read, Write, Resize, Close };
struct PtyWork {
  std::shared_ptr<ProcessPty> pty;
  PtyOperation operation;
  HPCON console = nullptr;
  COORD size{};
  std::vector<BYTE> bytes;
  DWORD error = 0;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
};

static void executePty(napi_env, void* data) {
  auto& job = *static_cast<PtyWork*>(data);
  auto& pty = *job.pty;
  if (job.operation == PtyOperation::Close) {
    pty.close(job.console);
  } else if (job.operation == PtyOperation::Resize) {
    const HRESULT result = pty.resize(job.console, job.size);
    if (FAILED(result)) job.error = HRESULT_CODE(result);
  } else if (job.operation == PtyOperation::Read) {
    DWORD count = 0;
    if (!ReadFile(pty.output.value, job.bytes.data(), static_cast<DWORD>(job.bytes.size()), &count, nullptr)) {
      const DWORD cause = GetLastError();
      if (cause != ERROR_BROKEN_PIPE) job.error = cause;
    }
    job.bytes.resize(count);
  } else {
    size_t offset = 0;
    while (offset < job.bytes.size()) {
      DWORD count = 0;
      if (!WriteFile(pty.input.value, job.bytes.data() + offset,
                     static_cast<DWORD>(job.bytes.size() - offset), &count, nullptr)) {
        job.error = GetLastError(); return;
      }
      if (!count) { job.error = ERROR_BROKEN_PIPE; return; }
      offset += count;
    }
  }
}

static void completePty(napi_env env, napi_status status, void* data) {
  std::unique_ptr<PtyWork> job(static_cast<PtyWork*>(data));
  napi_delete_async_work(env, job->work);
  napi_value result;
  if (status != napi_ok) job->error = ERROR_OPERATION_ABORTED;
  if (job->error) {
    failure(env, "ConPTY I/O", job->error);
    napi_get_and_clear_last_exception(env, &result);
    napi_reject_deferred(env, job->deferred, result);
    return;
  }
  if (job->operation != PtyOperation::Read) napi_get_undefined(env, &result);
  else if (job->bytes.empty()) napi_get_null(env, &result);
  else napi_create_buffer_copy(env, job->bytes.size(), job->bytes.data(), nullptr, &result);
  napi_resolve_deferred(env, job->deferred, result);
}

template<PtyOperation Operation>
static napi_value queuePty(napi_env env, napi_callback_info info) {
  auto* target = restrictedReceiver(env, info);
  if (!target) return nullptr;
  auto job = std::make_unique<PtyWork>();
  job->operation = Operation;
  job->pty = target->pty;
  if (!job->pty || (!job->pty->console && Operation != PtyOperation::Read)) {
    napi_throw_error(env, "E_PROCESS_CLOSED", "Terminal is closed"); return nullptr;
  }
  job->console = job->pty->console;
  napi_value promise, resource;
  if constexpr (Operation == PtyOperation::Read) job->bytes.resize(16384);
  if constexpr (Operation == PtyOperation::Write) {
    napi_value args[1]; void* bytes; size_t length;
    if (!arguments(env, info, 1, args)) return nullptr;
    if (napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length > MAXDWORD)
      return failure(env, "ConPTY input", ERROR_INVALID_PARAMETER);
    if (length) job->bytes.assign(static_cast<BYTE*>(bytes), static_cast<BYTE*>(bytes) + length);
  }
  if constexpr (Operation == PtyOperation::Resize) {
    napi_value args[2];
    if (!arguments(env, info, 2, args) || !ptySize(env, args, job->size)) return nullptr;
  }
  napi_create_string_utf8(env, "ConPTY", NAPI_AUTO_LENGTH, &resource);
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, executePty, completePty, job.get(), &job->work) != napi_ok)
    return nullptr;
  if (napi_queue_async_work(env, job->work) != napi_ok) {
    napi_delete_async_work(env, job->work); return failure(env, "ConPTY queue", ERROR_NOT_ENOUGH_MEMORY);
  }
  if constexpr (Operation == PtyOperation::Close) job->pty->console = nullptr;
  job.release();
  return promise;
}
