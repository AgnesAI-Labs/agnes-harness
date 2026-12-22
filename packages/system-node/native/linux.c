#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <node_api.h>
#include <openssl/evp.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

static napi_value fail(napi_env env, const char* operation, int error) {
  const char* code = "EIO";
  switch (error) {
    case EPIPE: code = "EPIPE"; break;
    case ENOTSOCK: code = "ENOTSOCK"; break;
    case EBADF: code = "EBADF"; break;
    case ECONNRESET: code = "ECONNRESET"; break;
    case ENOSPC: code = "ENOSPC"; break;
    case EDQUOT: code = "EDQUOT"; break;
    case EACCES: code = "EACCES"; break;
    case EPERM: code = "EPERM"; break;
    case EROFS: code = "EROFS"; break;
    case EBUSY: code = "EBUSY"; break;
    case EEXIST: code = "EEXIST"; break;
    case EINVAL: code = "EINVAL"; break;
    case EISDIR: code = "EISDIR"; break;
    case ELOOP: code = "ELOOP"; break;
    case EMFILE: case ENFILE: code = "EMFILE"; break;
    case ENOSYS: code = "ENOSYS"; break;
    case EXDEV: code = "EXDEV"; break;
    case ENOTSUP: code = "ENOTSUP"; break;
    case ENOENT: code = "ENOENT"; break;
    case ENOTDIR: code = "ENOTDIR"; break;
    case ENOTEMPTY: code = "ENOTEMPTY"; break;
    case ENOMEM: code = "ENOMEM"; break;
  }
  char message[192];
  snprintf(message, sizeof(message), "%s: %s failed", code, operation);
  napi_value text, name, result;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text);
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &name);
  napi_create_error(env, name, text, &result);
  napi_throw(env, result);
  return NULL;
}

static bool string_arg(napi_env env, napi_value value, char* out, size_t capacity) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok ||
      length == 0 || length >= capacity ||
      napi_get_value_string_utf8(env, value, out, capacity, &length) != napi_ok) {
    napi_throw_type_error(env, "EINVAL", "Expected a bounded nonempty string");
    return false;
  }
  return true;
}

static bool private_directory(const struct stat* value) {
  return S_ISDIR(value->st_mode) && value->st_uid == getuid() && (value->st_mode & 0077) == 0;
}

static bool private_file(const struct stat* value) {
  return S_ISREG(value->st_mode) && value->st_uid == getuid() && value->st_nlink == 1 &&
         (value->st_mode & 0077) == 0;
}

static bool lowercase_sha256(const char* value) {
  if (strlen(value) != 64) return false;
  for (size_t index = 0; index < 64; index++)
    if (!((value[index] >= '0' && value[index] <= '9') ||
          (value[index] >= 'a' && value[index] <= 'f'))) return false;
  return true;
}

/* Walk every component from the filesystem root. O_NOFOLLOW on only the final path would still
 * allow an attacker to replace an intermediate directory with a symlink before open(). */
static int open_absolute_directory(const char* path) {
  size_t length = strlen(path);
  if (length < 1 || path[0] != '/' || (length > 1 && path[length - 1] == '/')) {
    errno = EINVAL;
    return -1;
  }
  int directory = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (directory < 0) return -1;
  const char* cursor = path + 1;
  while (*cursor != '\0') {
    const char* slash = strchr(cursor, '/');
    size_t component_length = slash == NULL ? strlen(cursor) : (size_t)(slash - cursor);
    if (component_length == 0 || component_length > NAME_MAX ||
        (component_length == 1 && cursor[0] == '.') ||
        (component_length == 2 && cursor[0] == '.' && cursor[1] == '.')) {
      close(directory);
      errno = EINVAL;
      return -1;
    }
    char component[NAME_MAX + 1];
    memcpy(component, cursor, component_length);
    component[component_length] = '\0';
    int next = openat(directory, component, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (next < 0) {
      int saved = errno;
      close(directory);
      errno = saved;
      return -1;
    }
    close(directory);
    directory = next;
    if (slash == NULL) break;
    cursor = slash + 1;
  }
  return directory;
}

static napi_value delete_private_artifact(napi_env env, napi_callback_info info) {
  napi_value args[3];
  size_t count = 3;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3) {
    napi_throw_type_error(env, "EINVAL", "Expected root, relative path and digest");
    return NULL;
  }
  char root[4096], relative[80], expected[65];
  if (!string_arg(env, args[0], root, sizeof(root)) ||
      !string_arg(env, args[1], relative, sizeof(relative)) ||
      !string_arg(env, args[2], expected, sizeof(expected))) return NULL;
  if (root[0] != '/' || strlen(relative) != 67 || relative[2] != '/' ||
      !lowercase_sha256(expected) ||
      strncmp(relative, expected, 2) != 0 || strcmp(relative + 3, expected) != 0) {
    napi_throw_type_error(env, "EINVAL", "Invalid content-addressed artifact identity");
    return NULL;
  }

  int root_fd = open_absolute_directory(root);
  if (root_fd < 0) return fail(env, "open artifact root", errno);
  struct stat root_stat;
  int stat_result = fstat(root_fd, &root_stat);
  if (stat_result != 0 || !private_directory(&root_stat)) {
    int saved = stat_result == 0 ? EACCES : errno;
    close(root_fd);
    return fail(env, "validate artifact root", saved);
  }
  char shard[3] = {relative[0], relative[1], '\0'};
  int shard_fd = openat(root_fd, shard, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (shard_fd < 0) {
    int saved = errno;
    close(root_fd);
    return fail(env, "open artifact shard", saved);
  }
  struct stat shard_stat;
  stat_result = fstat(shard_fd, &shard_stat);
  if (stat_result != 0 || !private_directory(&shard_stat)) {
    int saved = stat_result == 0 ? EACCES : errno;
    close(shard_fd); close(root_fd);
    return fail(env, "validate artifact shard", saved);
  }
  const char* basename = relative + 3;
  int file_fd = openat(shard_fd, basename, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (file_fd < 0) {
    int saved = errno;
    close(shard_fd); close(root_fd);
    return fail(env, "open artifact", saved);
  }
  struct stat opened;
  stat_result = fstat(file_fd, &opened);
  if (stat_result != 0 || !private_file(&opened)) {
    int saved = stat_result == 0 ? EACCES : errno;
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "validate artifact", saved);
  }

  /* Hash the verified, already opened file. No AF_ALG socket: container seccomp commonly
   * denies that optional kernel interface. EVP also handles empty and multi-block files. */
  EVP_MD_CTX* hash = EVP_MD_CTX_new();
  if (!hash || EVP_DigestInit_ex(hash, EVP_sha256(), NULL) != 1) {
    EVP_MD_CTX_free(hash);
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "initialize artifact hash", EIO);
  }
  unsigned char block[65536];
  off_t remaining = opened.st_size;
  int hash_error = 0;
  while (remaining > 0) {
    size_t count = remaining < (off_t)sizeof(block) ? (size_t)remaining : sizeof(block);
    ssize_t got = read(file_fd, block, count);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) { hash_error = got < 0 ? errno : EIO; break; }
    if (EVP_DigestUpdate(hash, block, (size_t)got) != 1) { hash_error = EIO; break; }
    remaining -= got;
  }
  unsigned char bytes[32];
  unsigned int digest_size = 0;
  if (!hash_error && (EVP_DigestFinal_ex(hash, bytes, &digest_size) != 1 || digest_size != sizeof(bytes)))
    hash_error = EIO;
  EVP_MD_CTX_free(hash);
  if (hash_error) {
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "hash artifact", hash_error);
  }
  char actual[65];
  for (size_t index = 0; index < sizeof(bytes); index++)
    snprintf(actual + index * 2, 3, "%02x", bytes[index]);
  actual[64] = '\0';
  if (strcmp(actual, expected) != 0) {
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "verify artifact digest", EINVAL);
  }

  struct stat current;
  stat_result = fstatat(shard_fd, basename, &current, AT_SYMLINK_NOFOLLOW);
  if (stat_result != 0 ||
      !private_file(&current) || current.st_dev != opened.st_dev || current.st_ino != opened.st_ino ||
      current.st_size != opened.st_size ||
      current.st_mtim.tv_sec != opened.st_mtim.tv_sec || current.st_mtim.tv_nsec != opened.st_mtim.tv_nsec ||
      current.st_ctim.tv_sec != opened.st_ctim.tv_sec || current.st_ctim.tv_nsec != opened.st_ctim.tv_nsec) {
    int saved = stat_result == 0 ? EACCES : errno;
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "revalidate artifact entry", saved);
  }
  if (unlinkat(shard_fd, basename, 0) != 0) {
    int saved = errno;
    close(file_fd); close(shard_fd); close(root_fd);
    return fail(env, "unlink artifact", saved);
  }
  close(file_fd);
  if (fsync(shard_fd) != 0) {
    int saved = errno;
    close(shard_fd); close(root_fd);
    return fail(env, "sync artifact shard", saved);
  }
  close(shard_fd); close(root_fd);
  napi_value result;
  napi_create_bigint_int64(env, (int64_t)opened.st_size, &result);
  return result;
}

#include "rename-directory.h"
#include "skill-delete-posix.h"

/* Availability only: querying an ABI does not install a sandbox. */
static napi_value landlock_abi(napi_env env, napi_callback_info info) {
  (void)info;
  long abi = 0;
#ifdef SYS_landlock_create_ruleset
  abi = syscall(SYS_landlock_create_ruleset, NULL, 0, 1 /* LANDLOCK_CREATE_RULESET_VERSION */);
  if (abi < 0) {
    if (errno == ENOSYS || errno == EOPNOTSUPP) abi = 0;
    else return fail(env, "query Landlock ABI", errno);
  }
#endif
  napi_value result;
  napi_create_int64(env, abi, &result);
  return result;
}

/* glibc keeps the memory V8 frees after parsing and compiling a bundle; malloc_trim(0) hands its
 * free pages back to the kernel. It runs off the event loop, on Node's worker pool, but holds each
 * arena's lock while trimming it, so it may briefly contend for the main-arena lock with the JS
 * thread. Call it at turn or idle granularity, not on a hot path. Other C libraries have no
 * malloc_trim: there the promise resolves false and nothing happens. */
typedef struct { napi_async_work work; napi_deferred deferred; int released; } heap_trim_job;

static void heap_trim_execute(napi_env env, void* value) {
  (void)env;
  heap_trim_job* job = value;
#ifdef __GLIBC__
  job->released = malloc_trim(0);
#else
  job->released = 0;
#endif
}

static void heap_trim_complete(napi_env env, napi_status status, void* value) {
  heap_trim_job* job = value;
  napi_value result;
  napi_get_boolean(env, status == napi_ok && job->released != 0, &result);
  napi_resolve_deferred(env, job->deferred, result);
  napi_delete_async_work(env, job->work);
  free(job);
}

static napi_value trim_native_heap(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result, resource;
  heap_trim_job* job = calloc(1, sizeof(heap_trim_job));
  if (!job) return fail(env, "native heap trim allocation", ENOMEM);
  napi_create_string_utf8(env, "native heap trim", NAPI_AUTO_LENGTH, &resource);
  if (napi_create_promise(env, &job->deferred, &result) != napi_ok ||
      napi_create_async_work(env, NULL, resource, heap_trim_execute, heap_trim_complete, job, &job->work) != napi_ok) {
    free(job); return fail(env, "native heap trim creation", EIO);
  }
  if (napi_queue_async_work(env, job->work) != napi_ok) {
    napi_delete_async_work(env, job->work); free(job); return fail(env, "native heap trim queue", EIO);
  }
  return result;
}

#include "canonical-read-posix.h"
#include "canonical-fs-posix.h"
#include "fd-output-posix.h"

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value abi, function;
  register_fd_output(env, exports);
  napi_create_uint32(env, 1, &abi);
  napi_set_named_property(env, exports, "abiVersion", abi);
  napi_create_function(env, "openCanonicalExistingFile", NAPI_AUTO_LENGTH, open_canonical_existing_file, NULL, &function);
  napi_set_named_property(env, exports, "openCanonicalExistingFile", function);
  napi_create_function(env, "openCanonicalWritableFile", NAPI_AUTO_LENGTH, open_canonical_writable_file, NULL, &function);
  napi_set_named_property(env, exports, "openCanonicalWritableFile", function);
  napi_create_function(env, "openCanonicalExclusiveFile", NAPI_AUTO_LENGTH, open_canonical_exclusive_file, NULL, &function);
  napi_set_named_property(env, exports, "openCanonicalExclusiveFile", function);
  napi_create_function(env, "canonicalFs", NAPI_AUTO_LENGTH, canonical_fs, NULL, &function);
  napi_set_named_property(env, exports, "canonicalFs", function);
  napi_create_function(env, "openCanonicalFile", NAPI_AUTO_LENGTH, open_canonical_file, NULL, &function);
  napi_set_named_property(env, exports, "openCanonicalFile", function);
  napi_create_function(env, "listCanonicalDirectory", NAPI_AUTO_LENGTH, list_canonical_directory, NULL, &function);
  napi_set_named_property(env, exports, "listCanonicalDirectory", function);
  napi_create_function(env, "deleteSkillEntry", NAPI_AUTO_LENGTH, delete_skill_entry, NULL, &function);
  napi_set_named_property(env, exports, "deleteSkillEntry", function);
  napi_create_function(env, "deletePrivateArtifact", NAPI_AUTO_LENGTH,
                       delete_private_artifact, NULL, &function);
  napi_set_named_property(env, exports, "deletePrivateArtifact", function);
  napi_create_function(env, "renameDirectoryNoReplace", NAPI_AUTO_LENGTH,
                       rename_directory_no_replace, NULL, &function);
  napi_set_named_property(env, exports, "renameDirectoryNoReplace", function);
  napi_create_function(env, "landlockAbi", NAPI_AUTO_LENGTH, landlock_abi, NULL, &function);
  napi_set_named_property(env, exports, "landlockAbi", function);
  napi_create_function(env, "trimNativeHeap", NAPI_AUTO_LENGTH, trim_native_heap, NULL, &function);
  napi_set_named_property(env, exports, "trimNativeHeap", function);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
