#ifndef DOMPORT_POINTER_H
#define DOMPORT_POINTER_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* All calls are asynchronous from the host's perspective and run exclusively
 * on the document thread. Coordinates are viewport CSS pixels. */
#define DP_POINTER_DOWN 1u
#define DP_POINTER_MOVE 2u
#define DP_POINTER_UP 3u
#define DP_POINTER_CANCEL 4u
#define DP_POINTER_TOUCH 1u
#define DP_POINTER_PEN 2u
#define DP_POINTER_MOUSE 3u
typedef struct DpPointerSample {
    DpClick hit;
    uint32_t pointer, phase, device, buttons;
    float pressure, width, height;
} DpPointerSample;

/* position.view_id is the scroller. position.x and y are positive content
 * offsets. Sequence increases per surface generation, even across scrollers.
 * Coalesce only consecutive positions on the same view before scrollend. */
typedef struct DpScrollSample {
    DpClick position;
    uint64_t sequence;
    uint32_t finished;
} DpScrollSample;
DpStatus dp_enable_native_scroll(DpHandle handle, uint64_t generation);
DpStatus dp_pointer(DpHandle handle, DpPointerSample sample);
DpStatus dp_scroll(DpHandle handle, DpScrollSample sample);

/* Read after a successful ACK and whenever a document turn leaves no pending
 * mount. DP_EMPTY indicates no change. Release the immutable lease exactly as
 * for dp_flush. Ignore plans for a different surface, generation or revision.
 * Little-endian DPS2: magic[4], count:u32, surface, generation, revision,
 * last processed native sequence (four u64). Each 88-byte record is view:u64,
 * sticky/fixed scroller:u64, flags:u32, touch-action:u32, then eight f32 pairs:
 * offset, client, extent, min translation, max translation, sticky start and
 * end thresholds, then client origin (left, top border widths, zero for root).
 * Offset and extent are relative to this inner viewport. Child mount frames
 * remain relative to the border box, including after reparenting.
 * Apply sticky translation clamp(min(0,offset+end) raised to
 * at least offset+start, min, max). Flags in low-to-high order: overflow XY,
 * pan XY, clip XY, skip hit, sticky, fixed, overscroll containment XY. */
DpStatus dp_input_plan(DpHandle handle, uint64_t generation, DpBuffer *out);

#ifdef __cplusplus
}
#endif
#endif
