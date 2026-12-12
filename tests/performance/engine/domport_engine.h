#ifndef DOMPORT_ENGINE_H
#define DOMPORT_ENGINE_H
#include <stdint.h>
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
/* Release test build with --features engine-probe only. Call off the UI
 * thread, synchronously, with the bundled engine-input.json and a fresh path
 * in the app's Documents directory. All input storage remains caller-owned. */
int32_t dp_engine_probe(const char *report_path, const uint8_t *input, size_t length);
#ifdef __cplusplus
}
#endif
#endif
