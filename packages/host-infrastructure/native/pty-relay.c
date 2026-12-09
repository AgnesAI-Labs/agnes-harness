/* Host PTY relay. stdin/stdout carry terminal bytes; fd 3 carries resize/signal/close lines. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __APPLE__
#include <util.h>
#include <libproc.h>
#else
#include <pty.h>
#include <dirent.h>
#endif

static pid_t child;
/* Wake poll when the session leader exits even if a descendant keeps the slave open. */
static volatile sig_atomic_t wake_fd = -1;
static void child_changed(int sig) {
  int saved = errno;
  char byte = 1;
  (void)sig;
  if (wake_fd >= 0) (void)write((int)wake_fd, &byte, 1);
  errno = saved;
}
static int leader_exited(void) {
  siginfo_t info;
  memset(&info, 0, sizeof(info));
  int rc;
  do { rc = waitid(P_PID, (id_t)child, &info, WEXITED | WNOHANG | WNOWAIT); } while (rc < 0 && errno == EINTR);
  return rc == 0 && info.si_pid == child;
}
static void stop_session(int sig) {
  /* Interactive shells put jobs in separate process groups, all in this PTY session. */
#ifdef __APPLE__
  int n = proc_listallpids(NULL, 0);
  pid_t *pids = calloc((size_t)n + 128, sizeof(pid_t));
  if (pids) {
    n = proc_listallpids(pids, (n + 128) * (int)sizeof(pid_t));
    for (int i = 0; i < n; i++)
      if (pids[i] > 0 && getsid(pids[i]) == child) kill(pids[i], sig);
    free(pids);
  }
#else
  DIR *dir = opendir("/proc");
  if (dir) {
    struct dirent *entry;
    while ((entry = readdir(dir))) {
      pid_t pid = (pid_t)atoi(entry->d_name);
      if (pid > 0 && getsid(pid) == child) kill(pid, sig);
    }
    closedir(dir);
  }
#endif
  /* A control/cleanup request can arrive before the forked child calls setsid(). */
  if (kill(-child, sig) < 0 && errno == ESRCH) kill(child, sig);
}
static int copy_all(int fd, const char *data, size_t size) {
  while (size) {
    ssize_t n = write(fd, data, size);
    if (n < 0) { if (errno == EINTR) continue; return -1; }
    if (n == 0) return -1;
    data += n; size -= (size_t)n;
  }
  return 0;
}
int main(int argc, char **argv) {
  if (argc < 4) return 125;
  struct winsize size = { .ws_col = (unsigned short)atoi(argv[1]), .ws_row = (unsigned short)atoi(argv[2]) };
  int master, slave;
  if (openpty(&master, &slave, NULL, NULL, &size) < 0) { perror("openpty"); return 125; }
  child = fork();
  if (child < 0) { perror("fork"); close(master); close(slave); return 125; }
  if (child == 0) {
    close(master);
    /* Do not exec a shell unless it owns both its session and the controlling PTY.
       Check these steps explicitly: a best-effort login_tty leaves job control broken. */
    if (setsid() < 0 || ioctl(slave, TIOCSCTTY, 0) < 0 || tcsetpgrp(slave, getpgrp()) < 0) {
      perror("controlling tty"); _exit(125);
    }
    for (int fd = 0; fd < 3; fd++)
      if (dup2(slave, fd) < 0) { perror("dup2"); _exit(125); }
    if (slave > 2) close(slave);
    close(3);
    execvp(argv[3], argv + 3);
    perror("execvp"); _exit(127);
  }
  close(slave);
  signal(SIGPIPE, SIG_IGN);
  int wake[2];
  if (pipe(wake) < 0) { stop_session(SIGKILL); waitpid(child, NULL, 0); return 125; }
  wake_fd = wake[1];
  struct sigaction action = {0};
  action.sa_handler = child_changed;
  action.sa_flags = SA_NOCLDSTOP;
  sigemptyset(&action.sa_mask);
  if (fcntl(wake[1], F_SETFL, O_NONBLOCK) < 0 || sigaction(SIGCHLD, &action, NULL) < 0) {
    stop_session(SIGKILL); waitpid(child, NULL, 0); return 125;
  }
  struct pollfd fds[] = {{0, POLLIN, 0}, {master, POLLIN, 0}, {3, POLLIN, 0}, {wake[0], POLLIN, 0}};
  char buffer[8192], control[256], input[65536]; size_t used = 0, input_size = 0;
  int flags = fcntl(master, F_GETFL);
  if (flags < 0 || fcntl(master, F_SETFL, flags | O_NONBLOCK) < 0) {
    stop_session(SIGKILL); waitpid(child, NULL, 0); return 125;
  }
  int status = 0;
  int exited = leader_exited();
  for (;;) {
    if (exited) {
      /* Stop writers before the final drain. WNOWAIT pins the session ID through cleanup. */
      stop_session(SIGKILL);
      /* A writer that left the session could still hold the terminal. Bound its final output. */
      size_t remaining = 4 * 1024 * 1024;
      while (fds[1].fd >= 0 && remaining) {
        ssize_t n = read(master, buffer, remaining < sizeof(buffer) ? remaining : sizeof(buffer));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0 || copy_all(1, buffer, (size_t)n) < 0) break;
        remaining -= (size_t)n;
      }
      if (!remaining) fputs("PTY final output limited to 4 MiB\n", stderr);
      break;
    }
    fds[0].events = input_size < sizeof(input) ? POLLIN : 0;
    fds[1].events = POLLIN | (input_size ? POLLOUT : 0);
    if (poll(fds, 4, -1) < 0) { if (errno == EINTR) continue; break; }
    if (fds[3].revents & POLLIN) {
      (void)read(wake[0], buffer, sizeof(buffer));
      exited = leader_exited();
      if (exited) continue;
    }
    if (fds[1].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = read(master, buffer, sizeof(buffer));
      if (n == 0 || (n < 0 && errno == EIO)) {
        close(STDOUT_FILENO);
        fds[0].fd = fds[1].fd = -1;
        fds[0].revents = fds[1].revents = 0;
        input_size = 0;
      } else if (n > 0) {
        if (copy_all(1, buffer, (size_t)n) < 0) break;
      } else if (errno != EAGAIN && errno != EINTR) break;
    }
    if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = read(0, input + input_size, sizeof(input) - input_size);
      if (n <= 0) break;
      input_size += (size_t)n;
    }
    if (fds[1].revents & POLLOUT) {
      ssize_t n = write(master, input, input_size);
      if (n > 0) { input_size -= (size_t)n; memmove(input, input + n, input_size); }
      else if (n < 0 && errno != EAGAIN && errno != EINTR) break;
    }
    if (fds[2].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = read(3, buffer, sizeof(buffer));
      if (n <= 0) break;
      for (ssize_t i = 0; i < n; i++) {
        if (buffer[i] == '\n') {
          control[used] = 0; used = 0;
          unsigned int cols, rows;
          if (sscanf(control, "resize %u %u", &cols, &rows) == 2) {
            size.ws_col = (unsigned short)cols; size.ws_row = (unsigned short)rows;
            ioctl(master, TIOCSWINSZ, &size);
          } else if (!strcmp(control, "SIGINT")) {
            pid_t fg = tcgetpgrp(master); if (fg > 0) kill(-fg, SIGINT);
          } else if (!strcmp(control, "SIGTERM")) stop_session(SIGTERM);
          else if (!strcmp(control, "SIGHUP")) stop_session(SIGHUP);
          else if (!strcmp(control, "close")) goto done;
        } else if (used < sizeof(control) - 1) control[used++] = buffer[i];
        else goto done;
      }
    }
  }
done:
  if (!exited) stop_session(SIGKILL);
  close(master);
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  if (WIFSIGNALED(status)) {
    int sig = WTERMSIG(status);
    signal(sig, SIG_DFL);
    sigset_t signals;
    sigemptyset(&signals);
    sigaddset(&signals, sig);
    sigprocmask(SIG_UNBLOCK, &signals, NULL);
    raise(sig);
    return 128 + sig;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 125;
}
