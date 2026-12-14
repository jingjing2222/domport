#include "domport.h"
#include <assert.h>
_Static_assert(offsetof(DpClick, monotonic_ns) == 40, "click wire layout");
_Static_assert(sizeof(DpClick) == 48, "click size");
_Static_assert(sizeof(DpViewport) == 12, "viewport size");
int main(void) {
    assert(dp_abi_version() == DP_ABI_VERSION);
    DpHandle h = 0;
    DpViewport box = { 360, 800, 3 };
    DpStatus status = dp_create(1, box, &h);
    if (status == DP_UNSUPPORTED) {
        DpBytes empty = {0};
        uint64_t generation = 0;
        DpBuffer buffer = {0};
        assert(h == 0);
        assert(dp_load(h, DP_SCRIPT, empty, empty, &generation) == DP_UNSUPPORTED);
        assert(dp_flush(h, &buffer) == DP_UNSUPPORTED);
        assert(!generation && !buffer.token);
    } else {
        assert(status == DP_OK && h != 0);
        assert(dp_close(h) == DP_OK);
    }
    return 0;
}
