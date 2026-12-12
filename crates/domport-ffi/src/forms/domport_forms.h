#ifndef DOMPORT_FORMS_H
#define DOMPORT_FORMS_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* One immutable native snapshot per change. All indices are UTF-16 offsets
 * into value, the complete current text, encoded in UTF-8. Ordered offsets
 * are inclusive at start, exclusive at end. UINT32_MAX on both marked fields
 * means no composition. Input is borrowed only until dp_edit returns.
 * All calls on this API belong on the document thread. */
#define DP_EDIT_FOCUS 1u
#define DP_EDIT_BLUR 2u
#define DP_EDIT_SELECTION 3u
#define DP_EDIT_INSERT 4u
#define DP_EDIT_COMPOSITION 5u
#define DP_EDIT_BACKSPACE 6u
#define DP_EDIT_DELETE 7u
#define DP_EDIT_PASTE 8u
#define DP_EDIT_LINE_BREAK 9u
#define DP_EDIT_REPLACE 10u
#define DP_EDIT_UNDO 11u
#define DP_EDIT_REDO 12u

typedef struct DpEdit {
    DpClick source;
    uint64_t sequence, based_on;
    uint32_t intent, selection_start, selection_end, backward, marked_start, marked_end;
    DpBytes value;
} DpEdit;
DpStatus dp_edit(DpHandle handle, DpEdit edit);

/* Read after ACK and after a turn when no mount is pending. DP_EMPTY indicates
 * no changes. Release on every successful lease using dp_release_buffer.
 * DPE1 little-endian: magic[4], count:u32, surface, generation, revision (u64).
 * Records: view, command, based_on_native (u64), flags, selection range,
 * marked range, byte count (u32), then the exact UTF-8 bytes. Flags by bit:
 * focus, multiline, disabled, readonly, password, backward, text editor.
 * Never apply across a different generation, view or revision. Discard any
 * update for a native revision older than the editor's current sequence. */
DpStatus dp_editor_plan(DpHandle handle, uint64_t generation, DpBuffer *out);
#ifdef __cplusplus
}
#endif
#endif
