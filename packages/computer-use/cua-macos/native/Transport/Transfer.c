#include "Transfer.h"
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

enum { MaxLanes = 6 };

static bool transfer(int fd, const int *send, int *receive, int count) {
    if (count < 1 || count > MaxLanes) return false;
    union {
        struct cmsghdr align;
        unsigned char bytes[CMSG_SPACE(sizeof(int) * MaxLanes)];
    } control = {0};
    unsigned char marker = send ? count : 0;
    struct iovec byte = {&marker, 1};
    size_t size = count * sizeof(int);
    struct msghdr msg = {
        .msg_iov = &byte, .msg_iovlen = 1,
        .msg_control = control.bytes, .msg_controllen = (socklen_t)CMSG_SPACE(size),
    };
    if (send) {
        struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
        header->cmsg_level = SOL_SOCKET;
        header->cmsg_type = SCM_RIGHTS;
        header->cmsg_len = (socklen_t)CMSG_LEN(size);
        memcpy(CMSG_DATA(header), send, size);
        return sendmsg(fd, &msg, 0) == 1;
    }
    // recvmsg installs descriptors even if the marker or lane count is wrong.
    if (recvmsg(fd, &msg, 0) != 1) return false;
    struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
    if (marker != count || (msg.msg_flags & (MSG_CTRUNC | MSG_TRUNC)) ||
        !header || header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS ||
        header->cmsg_len != CMSG_LEN(size) || CMSG_NXTHDR(&msg, header)) goto reject;
    memcpy(receive, CMSG_DATA(header), size);
    for (int i = 0; i < count; i++) {
        if (fcntl(receive[i], F_SETFD, FD_CLOEXEC) != 0) goto reject;
    }
    return true;

reject:
    for (; header; header = CMSG_NXTHDR(&msg, header)) {
        if (header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS) continue;
        for (size_t offset = 0; CMSG_LEN(offset + sizeof(int)) <= header->cmsg_len;
             offset += sizeof(int)) {
            int lane;
            memcpy(&lane, CMSG_DATA(header) + offset, sizeof(lane));
            close(lane);
        }
    }
    return false;
}

bool agh_send_lanes(int fd, const int *lanes, int count) {
    return transfer(fd, lanes, NULL, count);
}
bool agh_receive_lanes(int fd, int *lanes, int count) {
    return transfer(fd, NULL, lanes, count);
}
