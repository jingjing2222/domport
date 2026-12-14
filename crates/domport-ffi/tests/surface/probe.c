#include "domport.h"
#include "inputs.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

// Exercise the exported ABI as a foreign caller. Both reference batches and
// the script are generated directly from the checked-in bytes by mobile.sh.
static int probe(unsigned iteration) {
    DpViewport viewport = {360, 800, 2.625};
    DpHandle handle = 0;
    DpBytes script = {contracts_fixtures_render_js, contracts_fixtures_render_js_len};
    DpBytes empty = {0};
    DpClick tap = {7, 1, 1, 2, 25, 24, 120000000};
    uint64_t generation = 0;
    DpBuffer initial = {0}, update = {0}, scratch = {0};
    assert(dp_abi_version() == DP_ABI_VERSION);
    assert(dp_create(7, viewport, &handle) == DP_OK && handle);
    assert(dp_load(handle, DP_SCRIPT, script, empty, &generation) == DP_OK && generation == 1);
    assert(dp_flush(handle, &initial) == DP_OK);
    assert(initial.token && initial.data && initial.len == contracts_fixtures_mount_1_bin_len);
    assert(memcmp(initial.data, contracts_fixtures_mount_1_bin, initial.len) == 0);
    assert(dp_flush(handle, &scratch) == DP_EMPTY && !scratch.data && !scratch.token);
    assert(dp_ack(handle, generation, 1, 1) == DP_OK);
    assert(dp_ack(handle, generation, 1, 1) == DP_STALE);
    assert(dp_click(handle, tap) == DP_OK);
    assert(dp_flush(handle, &update) == DP_OK);
    assert(update.token && update.data && update.len == contracts_fixtures_mount_2_bin_len);
    assert(memcmp(update.data, contracts_fixtures_mount_2_bin, update.len) == 0);
    assert(dp_release_buffer(update.token) == DP_OK);
    assert(dp_release_buffer(update.token) == DP_STALE);
    assert(dp_load(handle, DP_SCRIPT, script, empty, &generation) == DP_OK && generation == 2);
    assert(dp_click(handle, tap) == DP_STALE);
    assert(dp_ack(handle, 1, 2, 1) == DP_STALE);
    assert(dp_flush(handle, &scratch) == DP_OK);
    assert(dp_ack(handle, generation, 0, 0) == DP_OK);
    assert(dp_release_buffer(scratch.token) == DP_OK);
    assert(dp_flush(handle, &scratch) == DP_OK);
    assert(dp_ack(handle, generation, 2, 1) == DP_OK);
    assert(dp_release_buffer(scratch.token) == DP_OK);
    assert(dp_close(handle) == DP_OK && dp_close(handle) == DP_OK);
    assert(dp_click(handle, tap) == DP_CLOSED);
    assert(memcmp(initial.data, contracts_fixtures_mount_1_bin, initial.len) == 0);
    assert(dp_release_buffer(initial.token) == DP_OK);
    if (iteration == 0) {
        printf("DPM1 create %zu bytes, update %zu bytes, 300 to 200 CSS px, generation %llu\n",
               initial.len, update.len, (unsigned long long)generation);
    }
    return 0;
}

int main(void) {
    for (unsigned i = 0; i < 32; ++i) {
        probe(i);
    }
    puts("PASS C ABI 32 full QuickJS/DOM cycles, replacement, stale input, discard, release after close");
    return 0;
}
