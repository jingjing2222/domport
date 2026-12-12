#ifndef DOMPORT_SOURCES_H
#define DOMPORT_SOURCES_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* All operations run on the document owner thread. The registration is
 * private host configuration, never a document or script input. dp_open_app
 * in domport.h returns a request ID driven by dp_remote_step_with_cache.
 * Kind 9 indicates there is no local version and the initial download began.
 * Only the actual frame presenter can acknowledge presentation. */
#define DP_REMOTE_DOWNLOADING 9
DpStatus dp_register_app(DpHandle handle, DpBytes config_json);
DpStatus dp_app_presented(DpHandle handle, uint64_t generation, uint64_t revision,
                          uint64_t monotonic_ns, uint8_t meaningful_body);
DpStatus dp_app_background(DpHandle handle, uint64_t generation);

#ifdef __cplusplus
}
#endif
#endif
