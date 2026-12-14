package dev.domport.performance;

public final class ExtraLabelsTest {
    private static ExtraLabels list() {
        ExtraLabels labels = new ExtraLabels();
        labels.add(0, true, false, "#173224ff", "1. ");
        labels.add(0, true, false, "#173224ff", "2. ");
        return labels;
    }

    public static void main(String[] args) {
        ExtraLabels expected = list();
        expected.add(1, false, false, "#000000ff", "Clear skies");
        ExtraLabels mounted = list();
        mounted.add(0, false, true, "#173224ff", "All walks");
        assert !expected.matches(mounted) : "A parent-only revision hid a missing frame";
        mounted.add(1, false, false, "#000000ff", "Clear");
        assert !expected.matches(mounted) : "A partial frame satisfied the marker";
        mounted.add(1, false, false, "#000000ff", "\u00a0skies");
        assert expected.matches(mounted) : "Equivalent native fragments were rejected";
        mounted.add(1, false, false, "#000000ff", "skies");
        assert !expected.matches(mounted) : "Duplicated frame text was accepted";
        for (int change = 0; change < 5; ++change) {
            ExtraLabels wrong = change == 0 ? new ExtraLabels() : list();
            wrong.add(change == 1 ? 2 : 1, change == 2, change == 3,
                    change == 4 ? "#ffffffff" : "#000000ff", "Clear skies");
            assert !expected.matches(wrong) : "Lost label provenance " + change;
        }
        ExtraLabels noExtras = new ExtraLabels();
        noExtras.add(0, false, false, "#000000ff", "Neighboring control");
        assert noExtras.matches(new ExtraLabels()) : "Unrelated text counted as a nested frame";
    }
}
