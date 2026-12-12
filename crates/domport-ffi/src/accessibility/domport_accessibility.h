#ifndef DOMPORT_ACCESSIBILITY_H
#define DOMPORT_ACCESSIBILITY_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif

/* Main-thread controls refer only to a document-owned semantic snapshot.
 * All functions run on the document thread. Call after ACK and when a turn
 * finishes without a pending mount. DP_EMPTY means no semantic change.
 * Release each successful lease exactly once via dp_release_buffer.
 *
 * DPA1 little-endian layout
 * "DPA1", count:u32, surface, generation, revision, sequence (u64)
 * Per entry in DOM order
 *   node, view or zero (u64), role, flags, actions, fragments (u32),
 *   x, y, width, height (f32 viewport CSS pixels),
 *   name, value, hint byte lengths (u32), then the three UTF-8 strings,
 *   then one f32 viewport rectangle per text fragment.
 * Roles 1..20 are Text, Heading, Button, Link, Image, Editor, Checkbox,
 * Radio, Switch, Slider, Progress, Group, List, ListItem, Status, Scroll,
 * Tab, Option, Combobox and Alert. State bits 0..15 are Disabled, Selected,
 * Checked, Mixed, Expanded, Collapsed, Required, ReadOnly, Secure, Multiline,
 * Pressed, Invalid, Polite, Assertive, Current and Focused. Secure values are omitted.
 * Logical node identity survives changes to the optional backing view. */
DpStatus dp_accessibility_plan(DpHandle handle, uint64_t generation, DpBuffer *out);

#define DP_AX_ACTIVATE 1u
#define DP_AX_FOCUS 2u
#define DP_AX_INCREMENT 4u
#define DP_AX_DECREMENT 8u
#define DP_AX_FORWARD 16u
#define DP_AX_BACKWARD 32u

typedef struct DpAccessibilityAction {
    uint64_t surface_id, generation, revision, sequence, node_id, monotonic_ns;
    uint32_t action;
} DpAccessibilityAction;
DpStatus dp_accessibility_action(DpHandle handle, DpAccessibilityAction request);

#ifdef __cplusplus
}
#endif
#endif
