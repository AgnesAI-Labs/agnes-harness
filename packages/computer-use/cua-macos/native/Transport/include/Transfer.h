#include <stdbool.h>

// Pass one fixed set of already-open Host lanes on an authenticated Darwin socket.
bool agh_send_lanes(int socket, const int *lanes, int count);
bool agh_receive_lanes(int socket, int *lanes, int count);
