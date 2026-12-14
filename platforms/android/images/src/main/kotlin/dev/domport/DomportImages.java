package dev.domport;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import java.io.ByteArrayInputStream;
import java.io.IOException;

/** Stateless decoding on a document or resource worker. UI code receives the
 * immutable decoded bitmap. No source, context or JNI handle is retained. */
public final class DomportImages {
    private DomportImages() {}
    private static final int MAX_BYTES = 8 << 20;

    private static int orientation(byte[] data) {
        if (data.length < 4 || data[0] != (byte)0xff || data[1] != (byte)0xd8) return 1;
        try {
            return new ExifInterface(new ByteArrayInputStream(data)).getAttributeInt(
                ExifInterface.TAG_ORIENTATION, 1);
        } catch (IOException | IllegalArgumentException ignored) {
            return 1;
        }
    }

    // Check the actual codec before the DOM reports success. Bounds alone
    // can be available even if the compressed pixel stream is unusable.
    public static long inspect(byte[] data) {
        Bitmap decoded = decode(data);
        if (decoded == null) return 0;
        long size = ((long)decoded.getWidth() << 32) | decoded.getHeight();
        decoded.recycle();
        return size;
    }

    static long bounds(byte[] data) {
        if (data == null || data.length == 0 || data.length > MAX_BYTES) return 0;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        options.inScaled = false;
        BitmapFactory.decodeByteArray(data, 0, data.length, options);
        int width = options.outWidth, height = options.outHeight;
        if (width <= 0 || height <= 0 || width > 16384 || height > 16384
                || (long)width * height > 16777216) return 0;
        int tag = orientation(data);
        if (tag >= 5 && tag <= 8) return ((long)height << 32) | width;
        return ((long)width << 32) | height;
    }

    public static Bitmap decode(byte[] data) {
        long size = bounds(data);
        if (size == 0) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inScaled = false;
        options.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap image = BitmapFactory.decodeByteArray(data, 0, data.length, options);
        if (image == null) return null;
        Matrix correction = new Matrix();
        switch (orientation(data)) {
            case 2: correction.setScale(-1,1); break;
            case 3: correction.setRotate(180); break;
            case 4: correction.setScale(1,-1); break;
            case 5: correction.setRotate(90); correction.postScale(-1,1); break;
            case 6: correction.setRotate(90); break;
            case 7: correction.setRotate(-90); correction.postScale(-1,1); break;
            case 8: correction.setRotate(-90); break;
            default: break;
        }
        if (!correction.isIdentity()) {
            Bitmap corrected = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), correction, false);
            if (corrected != image) image.recycle();
            image = corrected;
        }
        if (image.getWidth() != (int)(size >>> 32) || image.getHeight() != (int)size) {
            image.recycle();
            return null;
        }
        return image;
    }
}
