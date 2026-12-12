package dev.domport;

import android.graphics.Typeface;
import android.graphics.fonts.Font;
import android.graphics.fonts.FontFamily;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/** Per-document-thread registry. The immutable Typeface can be handed to the UI. */
public final class DomportWebFonts {
    private DomportWebFonts() {}
    private static final ThreadLocal<Map<Integer, Map<String, Typeface>>> SCOPES = new ThreadLocal<>();

    public static boolean installUtf8(int scope, byte[] family, byte[] data) {
        return install(scope, new String(family, java.nio.charset.StandardCharsets.UTF_8), data);
    }

    public static boolean install(int scope, String family, byte[] data) {
        if (scope == 0 || family == null || family.isEmpty() || family.length() > 4096 ||
            data == null || data.length < 12 || data.length > (8 << 20)) return false;
        Map<Integer, Map<String, Typeface>> store = SCOPES.get();
        if (store == null) store = new HashMap<>();
        Map<String, Typeface> fonts = store.get(scope);
        if (fonts == null) fonts = new HashMap<>();
        String name = family.toLowerCase(Locale.ROOT);
        if (fonts.size() >= 128 && !fonts.containsKey(name)) return false;
        try {
            Typeface face = Build.VERSION.SDK_INT >= 29 ? Modern.load(data) : legacy(data);
            if (face == null) return false;
            fonts.put(name, face);
            store.put(scope, fonts);
            SCOPES.set(store);
            return true;
        } catch (RuntimeException | IOException e) {
            return false;
        }
    }

    private static final class Modern {
        static Typeface load(byte[] data) throws IOException {
            ByteBuffer bytes = ByteBuffer.allocateDirect(data.length);
            bytes.put(data);
            bytes.flip();
            Font font = new Font.Builder(bytes).build();
            FontFamily family = new FontFamily.Builder(font).build();
            return new Typeface.CustomFallbackBuilder(family).build();
        }
    }

    // Android 24–28 offers no public memory-backed Typeface constructor.
    // Use the app-private temporary directory and unlink before returning.
    private static Typeface legacy(byte[] data) throws IOException {
        File file = File.createTempFile("domport-face-", ".sfnt");
        try {
            try (FileOutputStream stream = new FileOutputStream(file)) { stream.write(data); }
            return Typeface.createFromFile(file);
        } finally {
            if (!file.delete()) throw new IOException("could not remove temporary font");
        }
    }

    static Typeface face(int scope, String family) {
        if (scope == 0) return null;
        Map<Integer, Map<String, Typeface>> store = SCOPES.get();
        Map<String, Typeface> fonts = store == null ? null : store.get(scope);
        return fonts == null ? null : fonts.get(family.toLowerCase(Locale.ROOT));
    }

    public static void release(int scope) {
        Map<Integer, Map<String, Typeface>> store = SCOPES.get();
        if (store == null) return;
        store.remove(scope);
        if (store.isEmpty()) SCOPES.remove();
    }
}
