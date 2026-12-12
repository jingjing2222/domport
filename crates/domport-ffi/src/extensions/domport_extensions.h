#ifndef DOMPORT_EXTENSIONS_H
#define DOMPORT_EXTENSIONS_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* All functions run on the surface's document thread. Input bytes and
 * registration arrays are borrowed only for the duration of one call.
 * C ownership rules from domport.h also apply to this interface. */
#define DP_EXT_IOS 1u
#define DP_EXT_ANDROID 2u

#define DP_EXT_HAPTICS_SELECTION_CHANGED 1u
#define DP_EXT_IOS_PROBE_PING 2u
#define DP_EXT_ANDROID_PROBE_PING 3u

#define DP_EXT_POLICY_DENIED 0u
#define DP_EXT_ALLOWED 1u
#define DP_EXT_PERMISSION_DENIED 2u

#define DP_EXT_RESULT_OK 0u
#define DP_EXT_RESULT_UNSUPPORTED 1u
#define DP_EXT_RESULT_INCOMPATIBLE 2u
#define DP_EXT_RESULT_POLICY 3u
#define DP_EXT_RESULT_PERMISSION 4u
#define DP_EXT_RESULT_CANCELLED 5u
#define DP_EXT_RESULT_FAILED 6u

typedef struct DpExtensionRegistration {
    uint32_t operation, major, minor, access;
} DpExtensionRegistration;
typedef struct DpExtensionHost {
    DpBytes app, origin, account;
    uint32_t target, allow_test_probes;
    const DpExtensionRegistration *registrations;
    size_t count;
} DpExtensionHost;
typedef struct DpExtensionCall {
    uint64_t surface_id, generation, request_id, grant;
    uint32_t operation;
} DpExtensionCall;

/* Separate trusted, local test-app entry. Never forward URL content or a
 * page-provided host configuration. Host identity, registrations and access
 * are authoritative. Supply a canonical HTTPS origin without a trailing slash.
 * A required compatibility failure runs no JS and keeps the old document. */
DpStatus dp_load_extension_script(DpHandle handle, DpBytes script,
    DpBytes requirements, DpExtensionHost host, uint64_t *generation);

/* Drain jobs until DP_EMPTY after every turn, independent of dp_flush.
 * Dispatch each DP_OK exactly once using the generated UI registry.
 * Check the active document and current OS authorization on the UI thread
 * immediately before any side effect. Never block a thread for the reply. */
DpStatus dp_extension_next(DpHandle handle, uint64_t generation, DpExtensionCall *out);

/* Echo the complete call. A successful probe carries a UTF-8 string.
 * Failure carries an ASCII domain error code. All other payloads are empty.
 * DP_STALE means a mismatch, already settled or superseded document. */
DpStatus dp_extension_complete(DpHandle handle, DpExtensionCall call,
    uint32_t result, DpBytes payload);
DpStatus dp_extension_cancel(DpHandle handle, DpExtensionCall call);

/* Notify a change for the current document. Denial retires outstanding
 * actions and invalidates the old grant before Promise handlers run. */
DpStatus dp_extension_access(DpHandle handle, uint64_t generation,
    uint32_t operation, uint32_t access);
#ifdef __cplusplus
}
#endif
#endif
