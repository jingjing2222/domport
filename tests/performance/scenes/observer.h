#ifndef DOMPORT_SCENE_OBSERVER_H
#define DOMPORT_SCENE_OBSERVER_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif
/* web-scene test builds only. Call on the document thread with the exact
 * generation and revision displayed by the UI. On success copy the UTF-8
 * JSON before returning the lease exactly once with dp_release_buffer.
 * Recheck the UI generation and revision before using the view IDs. */
DpStatus dp_scene_observe(DpHandle handle, uint64_t generation, uint64_t revision,
                          DpBytes selector, DpBuffer *out);
#ifdef __cplusplus
}
#endif
#endif
