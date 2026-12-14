#ifndef DOMPORT_RECOVERY_H
#define DOMPORT_RECOVERY_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* Document thread only. Inputs and callback bytes are borrowed for one call.
 * A nonempty ticket identifies a pending candidate before script evaluation.
 * Empty ticket retires that marker. Neither is evidence of a crash.
 * Callbacks must not reenter the surface. On successful installation the
 * observer owns its context until release on replacement or dp_close. */
typedef struct DpLaunchTicket { uint8_t bytes[64]; } DpLaunchTicket;
typedef struct DpRecoveryObserver {
    void *context;
    DpStatus (*notify)(void *context, uint64_t surface, uint64_t generation, DpBytes app, DpBytes ticket);
    void (*release)(void *context);
} DpRecoveryObserver;
DpStatus dp_recovery_observe(DpHandle handle, DpRecoveryObserver observer);
DpStatus dp_recovery_ticket(DpHandle handle, DpBytes app, uint64_t generation, DpLaunchTicket *out);
/* Confirm only after an independent native diagnostic identifies this launch.
 * Submit after app registration and before pinning the next document. */
DpStatus dp_recovery_crash(DpHandle handle, DpBytes app, DpBytes ticket);
DpStatus dp_recovery_background(DpHandle handle, uint64_t generation);
DpStatus dp_recovery_closed(DpHandle handle, uint64_t generation);
/* Bounded, redacted JSON. Release the result using dp_release_buffer. */
DpStatus dp_recovery_history(DpHandle handle, DpBytes app, DpBuffer *out);
#ifdef __cplusplus
}
#endif
#endif
