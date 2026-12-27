#include <poll.h>
#include <sys/socket.h>
#ifdef __linux__
#include <sys/ioctl.h>
#endif

static bool fd_index(napi_env env, napi_value v, int* result) {
  double n;
  if (napi_get_value_double(env, v, &n) != napi_ok || !(n >= 0 && n <= INT_MAX) || n != (int)n)
    return false;
  *result = (int)n;
  return true;
}

struct fd_bytes { int fd; char* data; size_t length; };

static bool write_args(napi_env env, napi_callback_info info, struct fd_bytes* bytes) {
  napi_value args[4], buffer;
  size_t argc = 4, size, view_offset;
  napi_typedarray_type type;
  void* data;
  int offset, length;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
      !fd_index(env, args[0], &bytes->fd) ||
      napi_get_typedarray_info(env, args[1], &type, &size, &data, &buffer, &view_offset) != napi_ok ||
      type != napi_uint8_array || !fd_index(env, args[2], &offset) || !fd_index(env, args[3], &length) ||
      (size_t)offset > size || (size_t)length > size - (size_t)offset) return false;
  bytes->data = offset ? (char*)data + offset : (char*)data;
  bytes->length = (size_t)length;
  return true;
}

static napi_value write_count(napi_env env, ssize_t count, const char* operation) {
  if (count < 0) {
    if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) return fail(env, operation, errno);
    count = 0;
  }
  napi_value result;
  napi_create_int64(env, count, &result);
  return result;
}

static napi_value try_write_socket(napi_env env, napi_callback_info info) {
  struct fd_bytes bytes;
  if (!write_args(env, info, &bytes)) return fail(env, "socket write arguments", EINVAL);
  int flags = MSG_DONTWAIT;
#ifdef __APPLE__
  /* XNU's sosendcheck uses MSG_DONTWAIT for the socket-buffer lock and MSG_NBIO
     for buffer space. The latter is defined in bsd/sys/socket_private.h. */
  flags |= 0x20000; /* MSG_NBIO */
#endif
#ifdef MSG_NOSIGNAL
  flags |= MSG_NOSIGNAL;
#endif
  size_t length = bytes.length;
#ifdef __linux__
  /* Linux AF_UNIX stream sockets allocate one sk_buff per send() and only release
     its wmem charge once the entire sk_buff is read. Bounding each send to a small
     fraction of SO_SNDBUF lets slow readers release write space within the stall window. */
  int sndbuf = 0;
  socklen_t optlen = sizeof(sndbuf);
  if (length > 256 && getsockopt(bytes.fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, &optlen) == 0 && sndbuf > 0) {
    size_t cap = (size_t)(sndbuf / 18);
    if (cap < 256) cap = 256;
    if (length > cap) length = cap;
  }
#endif
  ssize_t count = length ? send(bytes.fd, bytes.data, length, flags) : 0;
#ifdef __APPLE__
  /* XNU answers ENOTCONN to a send that lands while the peer is closing, and EPIPE to the
     next one. A socket that was never connected keeps answering ENOTCONN. */
  if (count < 0 && errno == ENOTCONN) count = send(bytes.fd, bytes.data, length, flags);
#endif
  return write_count(env, count, "send");
}

static int get_flags(int fd) {
  int flags;
  do flags = fcntl(fd, F_GETFL); while (flags < 0 && errno == EINTR);
  return flags;
}

/* Called by the disposable writer process. Another writer can race poll() or change
   descriptor flags; the parent never waits in the kernel on this borrowed pipe. */
static napi_value try_write_pipe(napi_env env, napi_callback_info info) {
  struct fd_bytes bytes;
  if (!write_args(env, info, &bytes)) return fail(env, "pipe write arguments", EINVAL);
  int flags = get_flags(bytes.fd);
  if (flags < 0) return fail(env, "get descriptor flags", errno);
  if (flags & O_NONBLOCK) return write_count(env, write(bytes.fd, bytes.data, bytes.length), "write");
  size_t total = 0;
  struct pollfd target = { .fd = bytes.fd, .events = POLLOUT };
  while (total < bytes.length && total < 4096) {
    int ready = poll(&target, 1, 0);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) return total ? write_count(env, total, "write") : fail(env, "poll", errno);
    if (!(target.revents & POLLOUT)) {
      if (!total && (target.revents & (POLLNVAL | POLLERR | POLLHUP)))
        return fail(env, "poll", target.revents & POLLNVAL ? EBADF : EPIPE);
      break;
    }
    size_t chunk = 1;
#ifdef __linux__
    /* A writable Linux pipe has a free page slot. Use its atomic capacity before
       occupying the slot; POLLOUT need not fire again until the entire page drains. */
    chunk = bytes.length - total < PIPE_BUF ? bytes.length - total : PIPE_BUF;
#endif
    ssize_t n = write(bytes.fd, bytes.data + total, chunk);
    if (n <= 0) return write_count(env, total ? (ssize_t)total : n, "write");
    total += (size_t)n;
  }
  return write_count(env, total, "write");
}

/* Linux can consume part of a full pipe page before it admits another write. */
static napi_value get_pipe_queued_bytes(napi_env env, napi_callback_info info) {
  napi_value result;
#ifdef __linux__
  napi_value args[1];
  size_t argc = 1;
  int fd, queued;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc == 1 &&
      fd_index(env, args[0], &fd) && ioctl(fd, FIONREAD, &queued) == 0 && queued >= 0) {
    napi_create_int32(env, queued, &result);
    return result;
  }
#endif
  napi_get_null(env, &result);
  return result;
}

static napi_value get_fd_blocking(napi_env env, napi_callback_info info) {
  napi_value args[1], result;
  size_t argc = 1;
  int fd;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 1 ||
      !fd_index(env, args[0], &fd)) return fail(env, "get blocking arguments", EINVAL);
  int flags = get_flags(fd);
  if (flags < 0) return fail(env, "get descriptor flags", errno);
  napi_get_boolean(env, !(flags & O_NONBLOCK), &result);
  return result;
}

static napi_value set_fd_blocking(napi_env env, napi_callback_info info) {
  napi_value args[2];
  size_t argc = 2;
  int fd;
  bool blocking;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
      !fd_index(env, args[0], &fd) || napi_get_value_bool(env, args[1], &blocking) != napi_ok)
    return fail(env, "set blocking arguments", EINVAL);
  int flags = get_flags(fd);
  if (flags < 0) return fail(env, "get descriptor flags", errno);
  int status;
  do status = fcntl(fd, F_SETFL, blocking ? flags & ~O_NONBLOCK : flags | O_NONBLOCK);
  while (status < 0 && errno == EINTR);
  if (status < 0) return fail(env, "set descriptor flags", errno);
  return NULL;
}

static void register_fd_output(napi_env env, napi_value exports) {
  /* Revision 2 accepts an atomic batch on a writable blocking Linux pipe. */
  napi_value version;
  napi_create_uint32(env, 2, &version);
  const napi_property_descriptor functions[] = {
    { "fdOutputPipeVersion", NULL, NULL, NULL, NULL, version, napi_default, NULL },
    { "tryWriteSocketNonBlocking", NULL, try_write_socket, NULL, NULL, NULL, napi_default, NULL },
    { "tryWritePipeNonBlocking", NULL, try_write_pipe, NULL, NULL, NULL, napi_default, NULL },
    { "getPipeQueuedBytes", NULL, get_pipe_queued_bytes, NULL, NULL, NULL, napi_default, NULL },
    { "getFdBlocking", NULL, get_fd_blocking, NULL, NULL, NULL, napi_default, NULL },
    { "setFdBlocking", NULL, set_fd_blocking, NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
}
