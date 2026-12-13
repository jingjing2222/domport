package dev.domport;

/** A CSS strut sets the minimum ascent and descent for a line. The primary
 * shaping font may differ from the font that supplies those metrics. */
final class CssLineMetrics {
    private CssLineMetrics() {}

    static float side(float strut, float primary, int measured, float scale, float density) {
        // StaticLayout reports integral distances at shaping scale. An
        // upward round of the primary font is not evidence of fallback.
        float distance = measured > Math.ceil(primary) ? Math.max(strut, measured) : strut;
        return Math.max(1, Math.round(distance * density / scale)) * scale / density;
    }
}
