#ifndef DOMPORT_TEXT_H
#define DOMPORT_TEXT_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* All calls, including the result sink, run synchronously on the surface's
 * document thread. Never dispatch to the UI thread or reenter the surface.
 * Neither the request nor sink may escape measure(). On success, invoke
 * deliver(sink, reply) exactly once and propagate its status. The host owns
 * the reply bytes and may release them as soon as deliver() returns.
 * Request and reply use DPT1 and DPL1 as specified by tests/text/README.md.
 */
typedef DpStatus (*DpTextResult)(void *sink, DpBytes reply);
typedef DpStatus (*DpTextMeasure)(void *context, DpBytes request, void *sink, DpTextResult deliver);
typedef struct DpTextBackend {
    void *context;
    DpTextMeasure measure;
} DpTextBackend;

/* Register after dp_create and before first load. Registration follows the
 * surface across all replacements. A zeroed backend unregisters it. The host
 * owns context, which must stay valid until successful replacement of this
 * registration, unregistration or dp_close. Failure keeps the old backend. */
DpStatus dp_set_text_backend(DpHandle handle, DpTextBackend backend);
#ifdef __cplusplus
}
#endif
#endif
