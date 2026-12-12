/* Foreign caller exercising the actual shared app and C ABI. No OS handler
 * is installed in this test. P11, P12 and P15 verify the native actions. */
#include "domport_extensions.h"
#include "inputs.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

#define BYTES(s) ((DpBytes){(const uint8_t *)(s), sizeof(s)-1})
#ifdef __ANDROID__
#define TARGET DP_EXT_ANDROID
#define PROBE DP_EXT_ANDROID_PROBE_PING
#else
#define TARGET DP_EXT_IOS
#define PROBE DP_EXT_IOS_PROBE_PING
#endif

static int contains(DpBuffer buffer, const char *text) {
    const size_t n = strlen(text);
    for (size_t i = 0; i + n <= buffer.len; ++i)
        if (!memcmp(buffer.data + i, text, n)) return 1;
    return 0;
}

static void mount(DpHandle h, uint64_t generation, uint64_t revision, const char *text) {
    DpBuffer batch;
    assert(dp_flush(h, &batch) == DP_OK);
    assert(contains(batch, text));
    assert(dp_release_buffer(batch.token) == DP_OK);
    assert(dp_ack(h, generation, revision, 1) == DP_OK);
}

int main(void) {
    const DpBytes empty = {0};
    const DpBytes app = {examples_web_assets_extensions_app_js, examples_web_assets_extensions_app_js_len};
    const DpBytes manifest = {examples_web_assets_extensions_domport_requires_json,
                              examples_web_assets_extensions_domport_requires_json_len};
    DpExtensionRegistration table[] = {
        {DP_EXT_HAPTICS_SELECTION_CHANGED, 1, 0, DP_EXT_ALLOWED},
        {PROBE, 1, 0, DP_EXT_ALLOWED},
    };
    DpExtensionHost host = {BYTES("demo"), BYTES("https://app.example"), BYTES("alice"), TARGET, 1, table, 2};
    DpHandle h = 0;
    uint64_t generation = 0;
    DpClick tap = {7, 1, 1, 2, 25, 24, 120000000};
    DpExtensionCall first, second, probe, scratch;
    assert(dp_create(7, (DpViewport){360, 800, 2}, &h) == DP_OK);
    assert(dp_load_extension_script(h, app, manifest, host, &generation) == DP_OK);
    assert(generation == 1);
    assert(dp_extension_next(h, generation, &scratch) == DP_EMPTY);
    mount(h, generation, 1, "Check extensions");
    assert(dp_click(h, tap) == DP_OK);
    assert(dp_extension_next(h, generation, &first) == DP_OK);
    assert(dp_extension_next(h, generation, &second) == DP_OK);
    assert(dp_extension_next(h, generation, &probe) == DP_OK);
    assert(dp_extension_next(h, generation, &scratch) == DP_EMPTY);
    assert(first.operation == table[0].operation && second.operation == first.operation);
    assert(first.grant && first.grant == second.grant && first.request_id != second.request_id);
    assert(probe.operation == PROBE && first.grant != probe.grant);
    scratch = first;
    scratch.grant = probe.grant;
    assert(dp_extension_cancel(h, scratch) == DP_STALE);
    assert(dp_extension_cancel(h, second) == DP_OK);
    assert(dp_extension_complete(h, second, DP_EXT_RESULT_OK, empty) == DP_STALE);
    assert(dp_extension_complete(h, probe, DP_EXT_RESULT_OK, BYTES("pong")) == DP_OK);
    assert(dp_extension_complete(h, first, DP_EXT_RESULT_OK, empty) == DP_OK);
    assert(dp_extension_complete(h, first, DP_EXT_RESULT_OK, empty) == DP_STALE);
    mount(h, generation, 2, "cancelled");

    tap.revision = 2;
    assert(dp_extension_access(h, generation, table[0].operation, DP_EXT_PERMISSION_DENIED) == DP_OK);
    assert(dp_click(h, tap) == DP_OK);
    assert(dp_extension_next(h, generation, &probe) == DP_OK && probe.operation == PROBE);
    assert(dp_extension_next(h, generation, &scratch) == DP_EMPTY);
    assert(dp_extension_complete(h, probe, DP_EXT_RESULT_FAILED, BYTES("probe.error")) == DP_OK);
    mount(h, generation, 3, "denied");

    tap.revision = 3;
    assert(dp_click(h, tap) == DP_OK);
    assert(dp_extension_next(h, generation, &probe) == DP_OK && probe.operation == PROBE);
    assert(dp_load(h, DP_SCRIPT, app, empty, &generation) == DP_OK && generation == 2);
    assert(dp_extension_complete(h, probe, DP_EXT_RESULT_OK, BYTES("late")) == DP_STALE);
    assert(dp_extension_next(h, generation, &scratch) == DP_STALE);
    assert(dp_close(h) == DP_OK);
    assert(dp_extension_cancel(h, probe) == DP_CLOSED);
    printf("PASS extension ABI target=%u two haptics requests, probe=%u, denied, cancelled, stale, closed\n", TARGET, PROBE);
    return 0;
}
