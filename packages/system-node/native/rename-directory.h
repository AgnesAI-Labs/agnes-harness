/* Included after the platform's checked N-API argument/error helpers. */
static napi_value publish_directory(napi_env env, napi_callback_info info, bool exchange) {
  size_t argc = 2;
  napi_value args[2];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2)
    return fail(env, "rename directory arguments", EINVAL);
  char source[PATH_MAX], target[PATH_MAX];
  if (!string_arg(env, args[0], source, sizeof(source)) ||
      !string_arg(env, args[1], target, sizeof(target))) return NULL;
  size_t source_length = 0, target_length = 0;
  if (napi_get_value_string_utf8(env, args[0], NULL, 0, &source_length) != napi_ok ||
      napi_get_value_string_utf8(env, args[1], NULL, 0, &target_length) != napi_ok ||
      source[0] != '/' || target[0] != '/' ||
      strlen(source) != source_length || strlen(target) != target_length)
    return fail(env, "rename directory paths", EINVAL);
  struct stat status;
  if (lstat(source, &status) != 0) return fail(env, "inspect source directory", errno);
  if (!private_directory(&status)) return fail(env, "private source directory required", EACCES);
#if defined(__APPLE__)
  if (exchange) {
    if (lstat(target, &status) != 0) return fail(env, "inspect target directory", errno);
    if (!private_directory(&status)) return fail(env, "private target directory required", EACCES);
  }
  int result = renamex_np(source, target, exchange ? RENAME_SWAP : RENAME_EXCL);
#else
  (void)exchange;
  int result = renameat2(AT_FDCWD, source, AT_FDCWD, target, RENAME_NOREPLACE);
#endif
  if (result != 0) return fail(env, "rename directory without replacement", errno);
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

static napi_value rename_directory_no_replace(napi_env env, napi_callback_info info) {
  return publish_directory(env, info, false);
}

#if defined(__APPLE__)
static napi_value exchange_private_directories(napi_env env, napi_callback_info info) {
  return publish_directory(env, info, true);
}
#endif
