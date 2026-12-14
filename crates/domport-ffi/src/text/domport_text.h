#ifndef DOMPORT_TEXT_H
#define DOMPORT_TEXT_H
#include "domport.h"
#define DP_TYPOGRAPHY_V2 1
#define DP_MOUNT_LANGUAGE_V3 1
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

/* Opt in to DPT2 requests. After the RTL word the host reads a packed u16
 * weight (1..1000) and u8 italic (0 or 1), then the usual family, locale,
 * text and cluster boundaries. Return DPL1 or DPL2. DPL2 inserts two little-
 * endian f32 values after each baseline, before the cluster count, giving
 * top and bottom leading in CSS pixels. An optional DPC1 trailer after
 * the DPL2 font table carries two f32 values in em units, average advance
 * and horizontal font bounds. See tests/text/README.md. This registration
 * has the same synchronous lifetime rules as dp_set_text_backend. */
DpStatus dp_set_text_backend_v2(DpHandle handle, DpTextBackend backend);

/* Same storage and ACK rules as dp_flush. This call additionally negotiates
 * DPM1 bit 5 for font properties. Resolve the scoped face on the document
 * thread before delivering immutable font handles to the native UI. */
DpStatus dp_flush_with_fonts(DpHandle handle, DpBuffer *out);

/* Like dp_flush_with_fonts, additionally opt in to the little-endian
 * foreground RGBA value at DPM1 mask bit 7. Use consistently per surface. */
DpStatus dp_flush_with_text_styles(DpHandle handle, DpBuffer *out);

/* Opt in to DPM2 instead of DPM1 on this surface. The mask and all existing
 * fields match dp_flush_with_text_styles. A font (bit 5) additionally has
 * a packed little-endian u16 weight (1..1000) and u8 italic (0 or 1) after
 * its family bytes. Revision 0 denotes an unscoped system font. All other
 * revisions require a nonzero high word. Use consistently from first flush.
 * Buffer ownership and ACK rules are identical to dp_flush. */
DpStatus dp_flush_with_typography(DpHandle handle, DpBuffer *out);

/* Opt in to DPM3. After each DPM2 font style append a u8 byte count
 * followed by that many ASCII language tag bytes. Zero means unknown.
 * Use consistently from the first flush. Ownership and ACK are unchanged. */
DpStatus dp_flush_with_language(DpHandle handle, DpBuffer *out);

/* Register once before loading. The context remains owned by the host until
 * dp_close returns. Both callbacks run on the registering document thread,
 * synchronously, with borrowed data. Do not reenter the surface. Copy any
 * retained SFNT data. A scope is local to a single document and stays alive
 * while cached. release is called once per retired document scope. */
typedef struct DpWebFonts {
    void *context;
    DpStatus (*install)(void *context, uint32_t scope, DpBytes utf8_family, DpBytes sfnt);
    void (*release)(void *context, uint32_t scope);
} DpWebFonts;
DpStatus dp_set_web_fonts(DpHandle handle, DpWebFonts backend);
#ifdef __cplusplus
}
#endif
#endif
