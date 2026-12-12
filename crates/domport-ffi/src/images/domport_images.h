#ifndef DOMPORT_IMAGES_H
#define DOMPORT_IMAGES_H
#include "domport.h"
#ifdef __cplusplus
extern "C" {
#endif
/* The callback runs on the document thread. Never re-enter the surface,
 * retain either borrowed pointer or synchronously call the main thread.
 * Validate compressed bytes and return the EXIF-oriented pixel dimensions.
 * The host owns context until dp_close. */
typedef struct DpImageSize { uint32_t width; uint32_t height; } DpImageSize;
typedef DpStatus (*DpImageInspect)(void *context,DpBytes input,DpImageSize *out);
typedef struct DpImageBackend { void *context; DpImageInspect inspect; } DpImageBackend;
/* Register once, before the first load. Success opts this surface into DPM1
 * image keys and affine transforms. Unregistered hosts get original DPM1. */
DpStatus dp_enable_layout(DpHandle handle,DpImageBackend backend);
/* Separately opt in to DPM1 bit 6 after dp_enable_layout and before any
 * document. Box views read one byte, x=1 and y=2. Zero clears both axes. */
DpStatus dp_enable_clipping(DpHandle handle);
/* Resolve a nonzero key from this generation on the document thread.
 * Successful calls return an owned buffer. Release it with dp_release_buffer
 * on any thread, even after the originating document or surface closes. */
DpStatus dp_image_bytes(DpHandle handle,uint64_t generation,uint64_t key,DpBuffer *out);
#ifdef __cplusplus
}
#endif
#endif
