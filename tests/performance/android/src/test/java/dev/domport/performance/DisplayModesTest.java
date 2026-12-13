package dev.domport.performance;

import dev.domport.performance.DisplayModes.Mode;

public final class DisplayModesTest {
    public static void main(String[] args) {
        Mode[] modes = {
            new Mode(1, 1440, 2340, 60),
            new Mode(2, 1080, 2400, 60),
            new Mode(3, 1080, 2340, 90),
            new Mode(4, 1080, 2340, 60.5f),
            new Mode(5, 1080, 2340, 59.94f),
            new Mode(6, 1080, 2340, 120)
        };
        assert DisplayModes.preferred(1080, 2340, 60, modes) == 5 : "Wrong resolution or cadence";
        assert DisplayModes.preferred(1080, 2340, 120, modes) == 6 : "High refresh rate was ignored";
        assert DisplayModes.preferred(1440, 2340, 120, modes) == 0 : "Changed resolution for 120 Hz";
        assert DisplayModes.preferred(1080, 2340, 120, new Mode[0]) == 0 : "Unexpected display override";
    }
}
