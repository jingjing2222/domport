package dev.domport.orderprobe;

import android.app.Activity;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** A reference-only browser. The production SDK does not depend on this app. */
public final class OrderProbe extends Activity {
    private WebView browser;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String value = getIntent().getStringExtra("url");
        Uri uri = value != null ? Uri.parse(value) : Uri.EMPTY;
        if (!"http".equals(uri.getScheme()) || !"127.0.0.1".equals(uri.getHost())
                || !uri.getPath().startsWith("/case/")) {
            finish();
            return;
        }
        browser = new WebView(this);
        WebSettings settings = browser.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        browser.setWebViewClient(new WebViewClient());
        setContentView(browser);
        browser.loadUrl(value);
    }

    @Override public void onDestroy() {
        if (browser != null) {
            browser.stopLoading();
            browser.destroy();
        }
        super.onDestroy();
    }
}
