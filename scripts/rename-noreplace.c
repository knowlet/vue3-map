/* Same-volume directory publish that fails if the destination exists.
 * Linux: renameat2(RENAME_NOREPLACE). macOS: renamex_np(RENAME_EXCL).
 * Windows: MoveFileExW without MOVEFILE_REPLACE_EXISTING.
 */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/syscall.h>
#ifdef __APPLE__
#include <stdio.h>
#endif
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE 1
#endif
#endif

#include <node_api.h>
#include <string.h>

#ifndef _WIN32
static const char *code_for(int err) {
  switch (err) {
    case 17: return "EEXIST";
    case ENOTEMPTY: return "ENOTEMPTY";
    case ENOENT: return "ENOENT";
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case EBUSY: return "EBUSY";
    case EINVAL: return "EINVAL";
    case ENOTDIR: return "ENOTDIR";
    case EISDIR: return "EISDIR";
    case EXDEV: return "EXDEV";
    case EROFS: return "EROFS";
    case ENOSPC: return "ENOSPC";
    default: return "UNKNOWN";
  }
}
#endif

#ifndef _WIN32
static int move_noreplace(const char *from, const char *to) {
#ifdef __APPLE__
  if (renamex_np(from, to, 0x4) == 0) return 0;
#else
  if (syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE) == 0) return 0;
#endif
  return errno;
}
#endif

static void throw_code(napi_env env, const char *code, const char *message) {
  napi_value err;
  napi_value msg;
  napi_value code_value;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg);
  napi_create_error(env, NULL, msg, &err);
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
  napi_set_named_property(env, err, "code", code_value);
  napi_throw(env, err);
}

static napi_value RenameNoReplace(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  char from[4096];
  char to[4096];
  size_t from_len = 0;
  size_t to_len = 0;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  if (argc < 2) {
    throw_code(env, "EINVAL", "renameNoReplace requires two paths");
    return NULL;
  }
  napi_get_value_string_utf8(env, args[0], from, sizeof from, &from_len);
  napi_get_value_string_utf8(env, args[1], to, sizeof to, &to_len);
  if (from_len == 0 || to_len == 0 || from_len >= sizeof from || to_len >= sizeof to) {
    throw_code(env, "ENAMETOOLONG", "rename path is empty or too long");
    return NULL;
  }
#ifdef _WIN32
  wchar_t from_w[4096];
  wchar_t to_w[4096];
  if (MultiByteToWideChar(CP_UTF8, 0, from, -1, from_w, 4096) == 0 ||
      MultiByteToWideChar(CP_UTF8, 0, to, -1, to_w, 4096) == 0) {
    throw_code(env, "EINVAL", "rename path is not utf8");
    return NULL;
  }
  if (!MoveFileExW(from_w, to_w, MOVEFILE_WRITE_THROUGH)) {
    DWORD win = GetLastError();
    const char *code = "UNKNOWN";
    if (win == ERROR_ALREADY_EXISTS || win == ERROR_FILE_EXISTS) code = "EEXIST";
    else if (win == ERROR_ACCESS_DENIED) code = "EPERM";
    else if (win == ERROR_FILE_NOT_FOUND || win == ERROR_PATH_NOT_FOUND) code = "ENOENT";
    else if (win == ERROR_DIR_NOT_EMPTY) code = "ENOTEMPTY";
    throw_code(env, code, "no-replace move failed");
    return NULL;
  }
#else
  int err = move_noreplace(from, to);
  if (err != 0) {
    throw_code(env, code_for(err), "no-replace rename failed");
    return NULL;
  }
#endif
  return NULL;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "renameNoReplace", NAPI_AUTO_LENGTH, RenameNoReplace, NULL, &fn);
  napi_set_named_property(env, exports, "renameNoReplace", fn);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
