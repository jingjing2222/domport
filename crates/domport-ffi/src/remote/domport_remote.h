#ifndef DOMPORT_REMOTE_H
#define DOMPORT_REMOTE_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* All commands and step run on the document owner thread. They never wait
 * on HTTP. A request ID identifies provisional work. Generations identify
 * admitted documents only. dp_cancel(handle,0) cancels the current request. */
#define DP_REMOTE_NONE 0
#define DP_REMOTE_START 1
#define DP_REMOTE_COMMIT 2
#define DP_REMOTE_FRAGMENT 3
#define DP_REMOTE_COMPLETE 4
#define DP_REMOTE_NO_CONTENT 5
#define DP_REMOTE_DOWNLOAD 6
#define DP_REMOTE_FAILED 7
#define DP_REMOTE_CANCELLED 8

typedef struct DpRemoteEvent {
    uint64_t request;
    uint64_t generation;
    uint32_t kind;
    uint16_t http_status;
    uint8_t active;
    uint8_t work;
    DpBuffer url;
} DpRemoteEvent;

/* UTF-8 JSON from the native host. Supply directory, account and scripting.
 * testRootPEM is accepted only in a build with remote-test-ca. It adds a
 * test certificate without disabling TLS verification. */
DpStatus dp_configure_remote(DpHandle handle, DpBytes json);
DpStatus dp_back(DpHandle handle, uint64_t *request);
DpStatus dp_forward(DpHandle handle, uint64_t *request);
DpStatus dp_retry(DpHandle handle, uint64_t *request);

/* DP_OK includes a successful no-event step (DP_REMOTE_NONE).
 * Step again for work. Schedule the next frame while active. COMMIT reaches
 * the host before any batch for that generation. When url.token is nonzero,
 * copy its UTF-8 bytes and return the lease via dp_release_buffer. */
DpStatus dp_remote_step(DpHandle handle, uint64_t monotonic_ns, DpRemoteEvent *event);

/* Optional one-entry native back/forward cache. Once negotiated, always
 * step this surface through the same entry point. On a COMMIT, take the
 * previously parked hierarchy if its generation equals restore. Then park
 * the outgoing hierarchy if its generation equals park. Zero means discard
 * or start fresh, respectively. All other events carry zero in both fields.
 * Old inputs are stale. Reattach under the event's new generation before
 * processing a diff. The two output buffers must be separate. */
typedef struct DpCachedViews {
    uint64_t park;
    uint64_t restore;
} DpCachedViews;
DpStatus dp_remote_step_with_cache(DpHandle handle, uint64_t monotonic_ns,
                                   DpRemoteEvent *event, DpCachedViews *views);
#ifdef __cplusplus
}
#endif
#endif
