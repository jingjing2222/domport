#ifndef DOMPORT_H
#define DOMPORT_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* ABI v1. The document thread creates a surface, serializes all calls on it
 * and closes it. Never wait for that thread while holding a UI lock.
 * Input bytes are borrowed for one call. Strings are length-delimited UTF-8.
 * Out arguments must be aligned, non-null, writable and distinct from inputs.
 * On failure, ignore all output. Zero is not a live handle or generation.
 * No exception may unwind into the caller. */
#define DP_ABI_VERSION 1u
#define DP_OK 0
#define DP_EMPTY 1
#define DP_UNSUPPORTED -1
#define DP_INVALID -2
#define DP_STALE -3
#define DP_CLOSED -4
#define DP_BUSY -5
#define DP_SCRIPT_ERROR -6
#define DP_DENIED -7
#define DP_WRONG_THREAD -8
#define DP_INTERNAL -9
#define DP_IO -10
#define DP_INCOMPATIBLE -11
#define DP_SCRIPT 1u
#define DP_HTML 2u
typedef uint64_t DpHandle;
typedef int32_t DpStatus;
typedef struct DpBytes { const uint8_t *data; size_t len; } DpBytes;
typedef struct DpViewport { float width, height, scale; } DpViewport;
typedef struct DpBuffer {
    const uint8_t *data;
    size_t len;
    uint64_t token;
} DpBuffer;
typedef struct DpWidthRead {
    uint64_t node_id, sequence;
    int32_t width;
} DpWidthRead;
typedef struct DpClick {
    uint64_t surface_id, generation, revision, view_id;
    float x, y;
    uint64_t monotonic_ns;
} DpClick;

uint32_t dp_abi_version(void);
DpStatus dp_create(uint64_t surface_id, DpViewport viewport, DpHandle *out);
DpStatus dp_resize(DpHandle handle, DpViewport viewport);
/* Loading a local script is reserved for isolated tests. App and URL entries
 * return request IDs. Only a committed replacement advances generation. */
DpStatus dp_load(DpHandle handle, uint32_t kind, DpBytes content, DpBytes base_url, uint64_t *generation);
DpStatus dp_open_app(DpHandle handle, DpBytes app_id, uint64_t *request);
DpStatus dp_load_url(DpHandle handle, DpBytes url, uint64_t *request);
DpStatus dp_cancel(DpHandle handle, uint64_t request);
/* DP_EMPTY means no new batch. Return the immutable bytes exactly once via
 * dp_release_buffer, even after discard/close. This is independent of ACK.
 * Tokens may be released on any thread. A successful ACK advances the view
 * revision. For a discard report the actual applied revision and applied=0.
 * Adapter transactions are atomic. Never ACK partially executed commands. */
DpStatus dp_flush(DpHandle handle, DpBuffer *out);
DpStatus dp_ack(DpHandle handle, uint64_t generation, uint64_t revision, uint8_t applied);
DpStatus dp_click(DpHandle handle, DpClick event);
/* Observation only. Read the latest JS offsetWidth result for this generation.
 * Does not trigger layout, run JS or read the current native frame. DP_EMPTY
 * means there has been no such read. Sequence numbers start at one. */
DpStatus dp_last_width_read(DpHandle handle, uint64_t generation, DpWidthRead *out);
DpStatus dp_release_buffer(uint64_t token);
DpStatus dp_close(DpHandle handle);
#ifdef __cplusplus
}
#endif
#endif
