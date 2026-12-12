#ifndef DOMPORT_FRAMEWORKS_H
#define DOMPORT_FRAMEWORKS_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif
/* Test-only. Requires cargo feature framework-fixtures. This interface
 * accepts supplied fixture bytes, never a network address. The ordinary
 * dp_click, dp_flush, dp_ack and dp_close retain their ownership rules. */
DpStatus dp_framework_load(DpHandle handle, DpBytes fixture, uint64_t *generation);
/* An empty editor argument reads a snapshot. Supplying an observed editor
 * value once releases the deferred hydration entry. Return the DpBuffer via
 * dp_release_buffer after copying, including when decoding failed. */
DpStatus dp_framework_inspect(DpHandle handle, uint64_t generation, DpBytes editor, DpBuffer *out);
#ifdef __cplusplus
}
#endif
#endif
